import { describe, expect, it } from "bun:test";
import { DISABLED_SANDBOX, type ResolvedSandboxConfig } from "../tools/sandbox-policy";
import { resolveShell } from "../tools/shell";
import { createShellInfoProbe, createShellInfoTool } from "../tools/shell-info";

const ENABLED: ResolvedSandboxConfig = {
	enabled: true,
	writablePaths: [],
	network: "blocked",
	onUnavailable: "error",
};

function countingRunner(out: string | null) {
	const calls: string[][] = [];
	return {
		calls,
		run: async (argv: string[]) => {
			calls.push(argv);
			return out;
		},
	};
}

describe("boundless_shell_info (#806)", () => {
	it("reports a POSIX satellite's bash version, path, OS, arch, and sandbox mode", async () => {
		const shell = resolveShell(undefined, { platform: "darwin" });
		const runner = countingRunner("bash 5.2.37(1)-release\n");
		const probe = createShellInfoProbe(shell, {
			run: runner.run,
			which: () => "/bin/sh",
			os: "darwin",
			osRelease: "25.0.0",
			arch: "arm64",
		});
		expect(await probe(ENABLED)).toEqual({
			kind: "posix",
			path: "/bin/sh",
			version: "bash 5.2.37",
			os: "darwin",
			osRelease: "25.0.0",
			arch: "arm64",
			sandbox: { mode: "seatbelt", network: "blocked", onUnavailable: "error", profile: "default" },
		});
	});

	it("distinguishes PowerShell Core from Windows PowerShell", async () => {
		const shell = resolveShell(undefined, {
			platform: "win32",
			which: (c) => (c === "pwsh" ? "pwsh" : null),
		});
		const core = createShellInfoProbe(shell, {
			run: countingRunner("Core 7.4.6\r\n").run,
			which: () => "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
			os: "win32",
			arch: "x64",
		});
		const coreInfo = await core(ENABLED);
		expect(coreInfo.kind).toBe("powershell");
		expect(coreInfo.version).toBe("PowerShell 7.4.6 (Core)");
		expect(coreInfo.path).toBe("C:\\Program Files\\PowerShell\\7\\pwsh.exe");
		expect(coreInfo.sandbox.mode).toBe("appcontainer-lowbox");

		const desktop = createShellInfoProbe(shell, {
			run: countingRunner("Desktop 5.1.26100.2161\r\n").run,
			os: "win32",
		});
		expect((await desktop(DISABLED_SANDBOX)).version).toBe(
			"Windows PowerShell 5.1.26100.2161 (Desktop)",
		);
		expect((await desktop(DISABLED_SANDBOX)).sandbox).toEqual({ mode: "off" });
	});

	it("reports the cmd.exe version from `ver`", async () => {
		const shell = resolveShell(undefined, { platform: "win32", which: () => null, env: {} });
		const probe = createShellInfoProbe(shell, {
			run: countingRunner("\r\nMicrosoft Windows [Version 10.0.26100.2605]\r\n").run,
			os: "win32",
		});
		const info = await probe(DISABLED_SANDBOX);
		expect(info.kind).toBe("cmd");
		expect(info.version).toBe("cmd 10.0.26100.2605");
	});

	it("probes once per process, not once per call, and still reads the live sandbox mode", async () => {
		const shell = resolveShell(undefined, { platform: "linux" });
		const runner = countingRunner("sh\n");
		const probe = createShellInfoProbe(shell, { run: runner.run, os: "linux" });
		const tool = createShellInfoTool("host-a", probe, ENABLED);
		const signal = new AbortController().signal;
		await tool({}, signal, "/repo");
		await tool({}, signal, "/repo");
		const off = await tool({}, signal, "/repo", { sandbox: DISABLED_SANDBOX });
		expect(runner.calls).toHaveLength(1);
		const body = JSON.parse(String((off.content[1] as { text: string }).text));
		expect(body.sandbox).toEqual({ mode: "off" });
		expect(body.version).toBe("sh");
		expect((off.content[0] as { text: string }).text).toContain("tool=boundless_shell_info");
	});

	it("reports a null version when the probe fails", async () => {
		const shell = resolveShell(undefined, { platform: "linux" });
		const probe = createShellInfoProbe(shell, { run: countingRunner(null).run, os: "linux" });
		const info = await probe(ENABLED);
		expect(info.version).toBeNull();
		expect(info.sandbox.mode).toBe("bubblewrap");
	});
});
