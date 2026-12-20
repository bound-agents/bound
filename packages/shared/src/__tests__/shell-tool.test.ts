import { describe, expect, it } from "bun:test";
import { isShellDisplayToolName, shellLangForTool } from "../shell-output";
import {
	describeRetiredShellTool,
	isShellToolName,
	legacyShellKind,
	normalizeShellKind,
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
});
