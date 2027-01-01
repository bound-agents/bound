import { describe, expect, it } from "bun:test";
import { resetMissingGrantsWarningForTest, warnMissingGrantsOnce } from "../tools/lowbox-runtime";
import {
	installedHelperPath,
	LOWBOX_SETUP_TASK_NAME,
	missingHostGrants,
	setupSandbox,
	uninstallSandboxSetup,
} from "../tools/lowbox-setup";

type Call = { command: string; args: string[] };

function fakeRun(results: Record<string, { status: number; stdout?: string; stderr?: string }>) {
	const calls: Call[] = [];
	const run = (command: string, args: string[]) => {
		calls.push({ command, args });
		const key = Object.keys(results).find((k) => `${command} ${args.join(" ")}`.startsWith(k));
		const r = key ? results[key] : { status: 0 };
		return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
	};
	return { calls, run };
}

const base = {
	platform: "win32" as const,
	helperPath: () => "C:\\Users\\u\\.bound\\bound-lowbox.exe",
	programFiles: "C:\\Program Files",
	copy: () => {},
	mkdir: () => {},
};

describe("warnMissingGrantsOnce", () => {
	it("warns once per session and ignores empty lists", () => {
		resetMissingGrantsWarningForTest();
		const lines: string[] = [];
		expect(warnMissingGrantsOnce([], (l) => lines.push(l))).toBe(false);
		expect(warnMissingGrantsOnce(undefined, (l) => lines.push(l))).toBe(false);
		expect(warnMissingGrantsOnce(["device:NUL"], (l) => lines.push(l))).toBe(true);
		expect(warnMissingGrantsOnce(["device:NUL"], (l) => lines.push(l))).toBe(false);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("device:NUL");
		expect(lines[0]).toContain("--setup-sandbox");
		resetMissingGrantsWarningForTest();
	});

	it("lists each missing grant once, by category and Windows path", () => {
		resetMissingGrantsWarningForTest();
		const lines: string[] = [];
		const missing = [
			"device:NUL",
			"ancestor:C:\\",
			"ancestor:C:\\Users\\Alice",
			"ancestor:c:\\",
			"ancestor:C:/users/alice/",
			"readonly:C:\\Users\\Alice",
			"ancestor:D:\\",
			"ancestor:C:\\Users\\Alice",
			"device:NUL",
			"posix-shim",
		];
		warnMissingGrantsOnce(missing, (l) => lines.push(l));
		resetMissingGrantsWarningForTest();
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain(
			"(device:NUL, ancestor:C:\\, ancestor:C:\\Users\\Alice, readonly:C:\\Users\\Alice, ancestor:D:\\, posix-shim)",
		);
		expect(lines[0]).toContain("`boundless --setup-sandbox`");
		expect(missing).toHaveLength(10);
	});
});

describe("setupSandbox", () => {
	it("is a no-op off Windows", () => {
		expect(setupSandbox({ platform: "linux" }).ok).toBe(true);
		expect(uninstallSandboxSetup({ platform: "darwin" }).ok).toBe(true);
	});

	it("refuses without elevation", () => {
		const { run, calls } = fakeRun({ "net session": { status: 2 } });
		const result = setupSandbox({ ...base, run });
		expect(result.ok).toBe(false);
		expect(result.message).toContain("elevated");
		expect(calls).toHaveLength(1);
	});

	it("installs the helper under Program Files, grants, and registers a SYSTEM boot task", () => {
		const copies: string[][] = [];
		const { run, calls } = fakeRun({});
		const result = setupSandbox({ ...base, run, copy: (a, b) => copies.push([a, b]) });
		const target = installedHelperPath("C:\\Program Files");
		expect(result.ok).toBe(true);
		expect(copies).toEqual([["C:\\Users\\u\\.bound\\bound-lowbox.exe", target]]);
		expect(calls[1]).toEqual({ command: target, args: ["setup-host"] });
		const task = calls[2];
		expect(task?.command).toBe("schtasks");
		expect(task?.args).toContain(LOWBOX_SETUP_TASK_NAME);
		expect(task?.args).toContain("ONSTART");
		expect(task?.args).toContain("SYSTEM");
		expect(task?.args).toContain(`"${target}" setup-host`);
	});

	it("reports a failed setup-host grant", () => {
		const target = installedHelperPath("C:\\Program Files");
		const { run } = fakeRun({
			[`${target} setup-host`]: { status: 3, stdout: '{"ok":false,"nul":"missing"}' },
		});
		const result = setupSandbox({ ...base, run });
		expect(result.ok).toBe(false);
		expect(result.message).toContain("missing");
	});

	it("names a non-system drive root setup-host could not grant (#1108)", () => {
		const target = installedHelperPath("C:\\Program Files");
		const { run } = fakeRun({
			[`${target} setup-host`]: {
				status: 3,
				stdout:
					'{"ok":false,"nul":"present","mountPointManager":"present","systemDriveRoot":"present","usersRoot":"present","driveRoots":{"D:":"present","P:":"missing"}}',
			},
		});
		const result = setupSandbox({ ...base, run });
		expect(result.ok).toBe(false);
		expect(result.message).toContain("missing ancestor:P:\\");
		expect(result.message).not.toContain("D:");
	});
});

describe("missingHostGrants", () => {
	it("lists every missing device and directory grant, including non-system drive roots (#1108)", () => {
		const stdout =
			'{"ok":false,"nul":"missing","mountPointManager":"granted","systemDriveRoot":"present","usersRoot":"missing","driveRoots":{"E:":"granted","P:":"missing"}}\n';
		expect(missingHostGrants(stdout, "C:")).toEqual([
			"device:NUL",
			"ancestor:C:\\Users",
			"ancestor:P:\\",
		]);
	});

	it("reports nothing missing for a complete report and null for non-JSON output", () => {
		expect(
			missingHostGrants(
				'{"ok":true,"nul":"present","mountPointManager":"present","systemDriveRoot":"present","usersRoot":"present","driveRoots":{}}',
			),
		).toEqual([]);
		expect(missingHostGrants('{"ok":false,"nul":"missing"}')).toEqual(["device:NUL"]);
		expect(missingHostGrants("Access is denied.")).toBeNull();
		expect(missingHostGrants("null")).toBeNull();
	});
});

describe("uninstallSandboxSetup", () => {
	it("deletes the task and the installed helper", () => {
		const removed: string[] = [];
		const { run, calls } = fakeRun({});
		const result = uninstallSandboxSetup({
			...base,
			run,
			exists: () => true,
			remove: (p) => removed.push(p),
		});
		expect(result.ok).toBe(true);
		expect(calls[1]?.args).toEqual(["/Delete", "/TN", LOWBOX_SETUP_TASK_NAME, "/F"]);
		expect(removed).toEqual([installedHelperPath("C:\\Program Files")]);
	});

	it("treats a missing task as already uninstalled", () => {
		const { run } = fakeRun({
			"schtasks /Delete": {
				status: 1,
				stderr: "ERROR: The system cannot find the file specified.",
			},
		});
		expect(uninstallSandboxSetup({ ...base, run, exists: () => false }).ok).toBe(true);
	});
});
