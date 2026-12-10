import { describe, expect, it } from "bun:test";
import {
	isShellDisplayToolName,
	parseShellOutput,
	shellLangForTool,
	splitToolDurationText,
} from "../shell-output";

describe("isShellDisplayToolName", () => {
	it("recognizes every shell tool surface", () => {
		for (const name of [
			"bash",
			"bms_bash",
			"boundless_bash",
			"boundless_sh",
			"boundless_zsh",
			"boundless_pwsh",
			"boundless_powershell",
			"boundless_cmd",
		]) {
			expect(isShellDisplayToolName(name)).toBe(true);
		}
	});

	it("rejects non-shell tools", () => {
		for (const name of ["boundless_read", "query", "bashful", "yard", "bms_read"]) {
			expect(isShellDisplayToolName(name)).toBe(false);
		}
	});
});

describe("shellLangForTool", () => {
	it("maps each shell to its highlighter language", () => {
		expect(shellLangForTool("bms_bash")).toBe("bash");
		expect(shellLangForTool("boundless_bash")).toBe("bash");
		expect(shellLangForTool("boundless_zsh")).toBe("bash");
		expect(shellLangForTool("boundless_pwsh")).toBe("powershell");
		expect(shellLangForTool("boundless_powershell")).toBe("powershell");
		expect(shellLangForTool("boundless_cmd")).toBe("bat");
	});
});

describe("splitToolDurationText", () => {
	it("splits the plain-string duration suffix off the body", () => {
		expect(splitToolDurationText("ok\n\n[duration: 0.120s]")).toEqual({
			text: "ok",
			durationMs: 120,
		});
	});

	it("splits a trailing joined duration line (ContentBlock[] flattened with \\n)", () => {
		expect(splitToolDurationText("ok\n[duration: 2.500s]")).toEqual({
			text: "ok",
			durationMs: 2500,
		});
	});

	it("leaves text without a marker untouched", () => {
		expect(splitToolDurationText("ok\n[duration: soon]")).toEqual({
			text: "ok\n[duration: soon]",
			durationMs: null,
		});
	});

	it("handles a bare marker", () => {
		expect(splitToolDurationText("[duration: 1.000s]")).toEqual({ text: "", durationMs: 1000 });
	});
});

describe("parseShellOutput", () => {
	it("drops the stream labels when stderr is empty", () => {
		expect(parseShellOutput("Exit code: 0\nstdout:\nhello\nworld\n\nstderr:\n")).toEqual({
			notes: "",
			guards: [],
			stdout: "hello\nworld",
			stderr: "",
			exitCode: 0,
		});
	});

	it("keeps stderr separate when present", () => {
		expect(parseShellOutput("Exit code: 2\nstdout:\npartial\nstderr:\nboom\n")).toEqual({
			notes: "",
			guards: [],
			stdout: "partial",
			stderr: "boom",
			exitCode: 2,
		});
	});

	it("preserves leading sandbox / guard notes", () => {
		const parsed = parseShellOutput(
			"[sandbox] strict\n[db] note\nExit code: 0\nstdout:\nx\nstderr:\n",
		);
		expect(parsed.notes).toBe("[sandbox] strict\n[db] note");
		expect(parsed.guards).toEqual([]);
		expect(parsed.stdout).toBe("x");
		expect(parsed.exitCode).toBe(0);
	});

	it("splits advisory tool-guard lines out of the notes (#581)", () => {
		const parsed = parseShellOutput(
			"[guard:shell-file-substitute] advisory: Prefer boundless_read\n[sandbox] strict\nExit code: 0\nstdout:\nx\nstderr:\n",
		);
		expect(parsed.guards).toEqual([
			{ guard: "shell-file-substitute", action: "advisory", summary: "Prefer boundless_read" },
		]);
		expect(parsed.notes).toBe("[sandbox] strict");
		expect(parsed.stdout).toBe("x");
	});

	it("collapses an empty run to no body", () => {
		expect(parseShellOutput("Exit code: 0\nstdout:\n\nstderr:\n")).toEqual({
			notes: "",
			guards: [],
			stdout: "",
			stderr: "",
			exitCode: 0,
		});
	});

	it("passes unlabeled bms_bash output through as stdout", () => {
		expect(parseShellOutput("a\nb")).toEqual({
			notes: "",
			guards: [],
			stdout: "a\nb",
			stderr: "",
			exitCode: null,
		});
	});

	it("drops bms_bash placeholder bodies for silent commands", () => {
		expect(parseShellOutput("Command completed successfully").stdout).toBe("");
		expect(parseShellOutput("Exit code: 3")).toEqual({
			notes: "",
			guards: [],
			stdout: "",
			stderr: "",
			exitCode: 3,
		});
	});

	it("keeps a stdout that itself mentions stderr: on its own line", () => {
		const parsed = parseShellOutput("Exit code: 0\nstdout:\nstderr:\nfake\nstderr:\n");
		expect(parsed.stdout).toBe("stderr:\nfake");
		expect(parsed.stderr).toBe("");
	});
});
