import { describe, expect, it } from "bun:test";
import {
	analyzeBashCommand,
	BASH_COMPLEXITY_WEIGHTS,
	MAX_BASH_ANALYSIS_INPUT_LENGTH,
} from "../bash-analysis";

describe("analyzeBashCommand", () => {
	it("summarizes a simple command", () => {
		const analysis = analyzeBashCommand("ls -la /tmp");
		expect(analysis).toEqual({
			parsed: true,
			hasSyntaxError: false,
			commandCount: 1,
			commandNames: ["ls"],
			pipelineCount: 0,
			maxPipelineDepth: 0,
			redirectionCount: 0,
			subshellCount: 0,
			controlFlowCount: 0,
			controlFlowTypes: [],
			heredocCount: 0,
			hereStringCount: 0,
			maxCommandSubstitutionDepth: 0,
			commands: [{ name: "ls", args: ["-la", "/tmp"], writesFile: false, heredoc: false }],
			complexityScore: 1,
			length: 11,
		});
	});

	it("counts pipeline stages and keeps distinct names in source order", () => {
		const analysis = analyzeBashCommand("cat a | grep x | sort | grep y; echo done");
		expect(analysis.commandCount).toBe(5);
		expect(analysis.commandNames).toEqual(["cat", "grep", "sort", "echo"]);
		expect(analysis.pipelineCount).toBe(1);
		expect(analysis.maxPipelineDepth).toBe(4);
	});

	it("tracks the longest of several pipelines", () => {
		const analysis = analyzeBashCommand("a | b && c | d | e");
		expect(analysis.pipelineCount).toBe(2);
		expect(analysis.maxPipelineDepth).toBe(3);
	});

	it("counts file, heredoc, and herestring redirections", () => {
		const analysis = analyzeBashCommand(
			"echo hi > out.txt 2>&1\ncat <<EOF\nbody\nEOF\nread x <<< word",
		);
		expect(analysis.redirectionCount).toBe(4);
		expect(analysis.heredocCount).toBe(1);
		expect(analysis.commandNames).toEqual(["echo", "cat", "read"]);
	});

	it("counts command substitutions, process substitutions, and subshells", () => {
		const analysis = analyzeBashCommand(
			"echo $(date) `whoami`; diff <(ls a) <(ls b); (cd / && pwd)",
		);
		// Two command substitutions, two process substitutions, one subshell.
		expect(analysis.subshellCount).toBe(5);
		// Sibling substitutions do not nest.
		expect(analysis.maxCommandSubstitutionDepth).toBe(1);
		expect(analysis.commandNames).toEqual(["echo", "date", "whoami", "diff", "ls", "cd", "pwd"]);
	});

	it("counts control flow and function definitions", () => {
		const analysis = analyzeBashCommand(
			[
				"f() { echo in; }",
				"if true; then f; fi",
				"for i in 1 2; do echo $i; done",
				"while false; do :; done",
				"until false; do :; done",
				"case $x in a) echo a;; esac",
			].join("\n"),
		);
		expect(analysis.controlFlowCount).toBe(6);
		expect(analysis.hasSyntaxError).toBe(false);
	});

	it("names declaration and unset commands by their keyword", () => {
		const analysis = analyzeBashCommand("export FOO=1; local y; unset FOO");
		expect(analysis.commandCount).toBe(3);
		expect(analysis.commandNames).toEqual(["export", "local", "unset"]);
	});

	it("flags syntax errors but still reports what parsed", () => {
		const analysis = analyzeBashCommand("echo ok; if then fi (");
		expect(analysis.parsed).toBe(true);
		expect(analysis.hasSyntaxError).toBe(true);
		expect(analysis.commandNames).toContain("echo");
	});

	it("analyzes multiline scripts", () => {
		const script = "#!/bin/bash\nset -e\n\nbuild() {\n  bun run build | tee build.log\n}\nbuild\n";
		const analysis = analyzeBashCommand(script);
		expect(analysis.commandNames).toEqual(["set", "bun", "tee", "build"]);
		expect(analysis.controlFlowCount).toBe(1);
		expect(analysis.pipelineCount).toBe(1);
		expect(analysis.length).toBe(script.length);
	});

	it("computes the documented weighted complexity score", () => {
		const analysis = analyzeBashCommand("if true; then cat a | grep b > out $(date); fi");
		const w = BASH_COMPLEXITY_WEIGHTS;
		expect(analysis.complexityScore).toBe(
			analysis.commandCount * w.command +
				analysis.pipelineCount * w.pipeline +
				analysis.redirectionCount * w.redirection +
				analysis.subshellCount * w.subshell +
				analysis.controlFlowCount * w.controlFlow,
		);
		// true, cat, grep, date = 4; 1 pipeline; 1 redirect; 1 substitution; 1 if.
		expect(analysis.complexityScore).toBe(4 + 2 + 1 + 3 + 2);
		expect(analyzeBashCommand("ls").complexityScore).toBeLessThan(analysis.complexityScore);
	});

	it("handles an empty command", () => {
		const analysis = analyzeBashCommand("");
		expect(analysis.parsed).toBe(true);
		expect(analysis.commandCount).toBe(0);
		expect(analysis.complexityScore).toBe(0);
	});

	it("falls back without parsing an oversized input", () => {
		const analysis = analyzeBashCommand("x".repeat(MAX_BASH_ANALYSIS_INPUT_LENGTH + 1));
		expect(analysis.parsed).toBe(false);
		expect(analysis.commandCount).toBe(0);
		expect(analysis.length).toBe(MAX_BASH_ANALYSIS_INPUT_LENGTH + 1);
	});
	it("counts a redirected middle stage in the same pipeline", () => {
		expect(analyzeBashCommand("a|b>x|c")).toMatchObject({
			pipelineCount: 1,
			maxPipelineDepth: 3,
			redirectionCount: 1,
		});
	});

	it("keeps a redirected command after an unquoted newline outside the preceding pipeline", () => {
		expect(analyzeBashCommand("a|b|c\nd>x")).toMatchObject({
			commandCount: 4,
			commandNames: ["a", "b", "c", "d"],
			pipelineCount: 1,
			maxPipelineDepth: 3,
		});
	});

	it("keeps a second pipeline after a redirect destination on a separate line", () => {
		expect(analyzeBashCommand("a|b|c|d>x\ne|f>x")).toMatchObject({
			commandCount: 6,
			pipelineCount: 2,
			maxPipelineDepth: 4,
			redirectionCount: 2,
		});
	});

	it("does not turn an escaped newline into a command separator", () => {
		expect(analyzeBashCommand("a|b|c \\\nd>x")).toMatchObject({
			commandCount: 3,
			commandNames: ["a", "b", "c"],
			pipelineCount: 1,
			maxPipelineDepth: 3,
		});
	});

	it("tracks the deepest command-substitution nesting, including backticks", () => {
		expect(analyzeBashCommand("echo $(a $(b $(c)))").maxCommandSubstitutionDepth).toBe(3);
		expect(analyzeBashCommand("echo $(a `b`)").maxCommandSubstitutionDepth).toBe(2);
		expect(analyzeBashCommand("echo $(a) $(b)").maxCommandSubstitutionDepth).toBe(1);
		// A process substitution is not a command substitution.
		expect(analyzeBashCommand("diff <(ls $(pwd)) b").maxCommandSubstitutionDepth).toBe(1);
	});
});
