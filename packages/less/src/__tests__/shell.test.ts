import { describe, expect, it } from "bun:test";
import { isShellToolName, resolveShell } from "../tools/shell";

describe("resolveShell — auto-detect (no override)", () => {
	it("defaults to POSIX sh on linux", () => {
		const r = resolveShell(undefined, { platform: "linux" });
		expect(r).toEqual({
			command: "sh",
			execFlag: "-c",
			toolName: "boundless_shell",
			label: "POSIX shell (sh)",
			kind: "posix",
		});
	});

	it("defaults to POSIX sh on darwin", () => {
		const r = resolveShell(undefined, { platform: "darwin" });
		expect(r.command).toBe("sh");
		expect(r.execFlag).toBe("-c");
		expect(r.toolName).toBe("boundless_shell");
		expect(r.kind).toBe("posix");
	});

	it("prefers PowerShell on win32 when pwsh is present", () => {
		const r = resolveShell(undefined, {
			platform: "win32",
			which: (c) => (c === "pwsh" ? "C:\\\\pwsh.exe" : null),
		});
		expect(r).toEqual({
			command: "C:\\\\pwsh.exe",
			execFlag: "-Command",
			toolName: "boundless_shell",
			label: "PowerShell",
			kind: "powershell",
		});
	});

	it("falls back to legacy powershell.exe on win32 when pwsh is absent", () => {
		const r = resolveShell(undefined, {
			platform: "win32",
			which: (c) => (c === "powershell.exe" ? "C:\\\\WINDOWS\\\\powershell.exe" : null),
		});
		expect(r.kind).toBe("powershell");
		expect(r.execFlag).toBe("-Command");
		expect(r.command).toBe("C:\\\\WINDOWS\\\\powershell.exe");
	});

	it("falls back to COMSPEC cmd.exe on win32 when no PowerShell is present", () => {
		const r = resolveShell(undefined, {
			platform: "win32",
			which: () => null,
			env: { COMSPEC: "C:\\\\WINDOWS\\\\system32\\\\cmd.exe" },
		});
		expect(r).toEqual({
			command: "C:\\\\WINDOWS\\\\system32\\\\cmd.exe",
			execFlag: "/c",
			toolName: "boundless_shell",
			label: "Windows Command Prompt (cmd.exe)",
			kind: "cmd",
		});
	});

	it("falls back to bare cmd.exe on win32 when COMSPEC is unset", () => {
		const r = resolveShell(undefined, {
			platform: "win32",
			which: () => null,
			env: {},
		});
		expect(r.command).toBe("cmd.exe");
		expect(r.execFlag).toBe("/c");
		expect(r.kind).toBe("cmd");
	});

	it("names the tool boundless_shell on every platform (#806)", () => {
		const names = new Set([
			resolveShell(undefined, { platform: "linux" }).toolName,
			resolveShell(undefined, { platform: "win32", which: (c) => (c === "pwsh" ? "pwsh" : null) })
				.toolName,
			resolveShell(undefined, { platform: "win32", which: () => null, env: {} }).toolName,
		]);
		expect([...names]).toEqual(["boundless_shell"]);
	});
});

describe("resolveShell — explicit override", () => {
	it("classifies a POSIX override path by basename and keeps -c semantics", () => {
		const r = resolveShell("/bin/zsh", { exists: () => true });
		expect(r).toEqual({
			command: "/bin/zsh",
			execFlag: "-c",
			toolName: "boundless_shell",
			label: "POSIX shell (zsh)",
			kind: "posix",
		});
	});

	it("classifies a bare pwsh override via PATH lookup", () => {
		const r = resolveShell("pwsh", { which: (c) => (c === "pwsh" ? "/usr/bin/pwsh" : null) });
		expect(r).toEqual({
			command: "pwsh",
			execFlag: "-Command",
			toolName: "boundless_shell",
			label: "PowerShell",
			kind: "powershell",
		});
	});

	it("classifies a cmd.exe override (with .exe suffix) as cmd", () => {
		const r = resolveShell("C:\\\\WINDOWS\\\\system32\\\\cmd.exe", { exists: () => true });
		expect(r.execFlag).toBe("/c");
		expect(r.kind).toBe("cmd");
	});

	it("classifies a powershell.exe override as powershell", () => {
		const r = resolveShell("C:\\\\WINDOWS\\\\powershell.exe", { exists: () => true });
		expect(r.execFlag).toBe("-Command");
		expect(r.kind).toBe("powershell");
	});

	it("treats an empty-string override as no override (auto-detect)", () => {
		const r = resolveShell("", { platform: "linux" });
		expect(r.command).toBe("sh");
	});

	it("throws a fatal error when an override path does not exist", () => {
		expect(() => resolveShell("/nonexistent/shell", { exists: () => false })).toThrow(
			/configured shell/i,
		);
	});

	it("throws a fatal error when a bare override is not found on PATH", () => {
		expect(() => resolveShell("notashell", { which: () => null })).toThrow(/configured shell/i);
	});
});

describe("isShellToolName", () => {
	it("recognizes boundless_shell", () => {
		expect(isShellToolName("boundless_shell")).toBe(true);
	});

	it("recognizes the retired per-platform names history may carry", () => {
		expect(isShellToolName("boundless_bash")).toBe(true);
		expect(isShellToolName("boundless_pwsh")).toBe(true);
		expect(isShellToolName("boundless_cmd")).toBe(true);
		expect(isShellToolName("boundless_sh")).toBe(true);
		expect(isShellToolName("boundless_zsh")).toBe(true);
		expect(isShellToolName("boundless_powershell")).toBe(true);
	});

	it("rejects non-shell boundless tools and unrelated names", () => {
		expect(isShellToolName("boundless_read")).toBe(false);
		expect(isShellToolName("boundless_shell_info")).toBe(false);
		expect(isShellToolName("boundless_mcp_github")).toBe(false);
		expect(isShellToolName("bms_bash")).toBe(false);
		expect(isShellToolName("bash")).toBe(false);
		expect(isShellToolName("boundless_bash_extra")).toBe(false);
	});
});
