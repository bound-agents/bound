import { describe, expect, it } from "bun:test";
import { isShellDisplayToolName, shellLangForTool } from "../shell-output";
import {
	describeRetiredShellTool,
	isLegacyShellInfoCall,
	isShellToolName,
	legacyShellInfoText,
	legacyShellKind,
	normalizeShellKind,
	registeredShellToolFor,
	SHELL_TOOL_NAME,
} from "../shell-tool";

describe("shell tool names (#806)", () => {
	it("maps retired names to their shell for display and history", () => {
		expect(legacyShellKind("boundless_bash")).toBe("posix");
		expect(legacyShellKind("boundless_pwsh")).toBe("powershell");
		expect(legacyShellKind("boundless_cmd")).toBe("cmd");
		expect(legacyShellKind(SHELL_TOOL_NAME)).toBeUndefined();
		expect(legacyShellKind("toString")).toBeUndefined();
	});

	it("classifies old and new names as shell tools", () => {
		for (const name of ["boundless_shell", "boundless_bash", "boundless_pwsh", "boundless_cmd"]) {
			expect(isShellToolName(name)).toBe(true);
			expect(isShellDisplayToolName(name)).toBe(true);
		}
		expect(isShellToolName("boundless_shell_info")).toBe(false);
	});

	it("highlights retired names by their shell and boundless_shell by the known kind", () => {
		expect(shellLangForTool("boundless_pwsh")).toBe("powershell");
		expect(shellLangForTool("boundless_cmd")).toBe("bat");
		expect(shellLangForTool("boundless_bash")).toBe("bash");
		expect(shellLangForTool("boundless_shell")).toBe("bash");
		expect(shellLangForTool("boundless_shell", "powershell")).toBe("powershell");
	});

	it("normalizes satellite shell descriptors from kinds or retired names", () => {
		expect(normalizeShellKind("cmd")).toBe("cmd");
		expect(normalizeShellKind("boundless_pwsh")).toBe("powershell");
		expect(normalizeShellKind("fish")).toBeUndefined();
		expect(normalizeShellKind(3)).toBeUndefined();
	});

	it("names the rename for a call to a retired name", () => {
		expect(describeRetiredShellTool("boundless_pwsh")).toContain("renamed boundless_shell");
		expect(describeRetiredShellTool("boundless_read")).toBeUndefined();
	});

	it("bridges boundless_shell to a pre-#806 client's registered shell name", () => {
		const legacy = new Set(["boundless_read", "boundless_pwsh"]);
		expect(registeredShellToolFor("boundless_shell", legacy)).toBe("boundless_pwsh");
		expect(registeredShellToolFor("boundless_read", legacy)).toBe("boundless_read");
		expect(registeredShellToolFor("boundless_write", legacy)).toBeUndefined();
		const current = new Set(["boundless_shell", "boundless_shell_info"]);
		expect(registeredShellToolFor("boundless_shell", current)).toBe("boundless_shell");
		expect(isLegacyShellInfoCall("boundless_shell_info", legacy)).toBe(true);
		expect(isLegacyShellInfoCall("boundless_shell_info", current)).toBe(false);
		expect(isLegacyShellInfoCall("boundless_shell_info", new Set(["boundless_read"]))).toBe(false);
	});

	it("builds shell info for a pre-#806 client from its descriptor", () => {
		const info = JSON.parse(legacyShellInfoText({ shell: "boundless_cmd", os: "win32" }));
		expect(info).toMatchObject({
			kind: "cmd",
			os: "win32",
			cwd: "unknown",
			version: "unknown",
			path: "unknown",
			sandbox: { mode: "unknown" },
		});
		expect(info.note).toContain("predates #806");
	});
});
