import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { MAX_BASH_ANALYSIS_INPUT_LENGTH } from "../bash-analysis";
import {
	analyzePowerShellCommand,
	checkShellComplexity,
	MAX_SHELL_SIMPLE_COMMANDS,
	type ShellComplexityDialect,
} from "../shell-complexity";

function reasons(command: string, dialect: ShellComplexityDialect): string[] {
	const verdict = checkShellComplexity(command, dialect);
	return verdict.rejected ? verdict.reasons : [];
}

describe("checkShellComplexity (bash)", () => {
	it("allows up to three simple commands across pipelines and lists", () => {
		expect(MAX_SHELL_SIMPLE_COMMANDS).toBe(3);
		for (const command of [
			"git status",
			"git log --oneline -5 | head -3",
			"cd pkg && bun test | tail -20",
			"a; b; c",
			"echo $(date)",
			'grep -rn "while true; do" src',
			"cat <<< word",
			"",
		]) {
			expect(checkShellComplexity(command, "bash")).toEqual({ rejected: false, parsed: true });
		}
	});

	it("rejects more than three simple commands, counting substitutions", () => {
		expect(reasons("a | b | c | d", "bash")).toEqual(["4 simple commands (limit 3)"]);
		expect(reasons("a && b; c || d", "bash")).toEqual(["4 simple commands (limit 3)"]);
		expect(reasons("a $(b) | c $(d)", "bash")).toEqual(["4 simple commands (limit 3)"]);
	});

	it("rejects every control-flow construct and function definitions", () => {
		expect(reasons("for i in 1 2; do echo $i; done", "bash")).toEqual(["a for loop"]);
		expect(reasons("for ((i=0; i<2; i++)); do :; done", "bash")).toEqual(["a for loop"]);
		expect(reasons("while true; do :; done", "bash")).toEqual(["a while/until loop"]);
		expect(reasons("until false; do :; done", "bash")).toEqual(["a while/until loop"]);
		expect(reasons("if true; then :; fi", "bash")).toEqual(["an if statement"]);
		expect(reasons("case $x in a) :;; esac", "bash")).toEqual(["a case statement"]);
		expect(reasons("f() { :; }", "bash")).toEqual(["a function definition"]);
	});

	it("rejects heredocs but not herestrings", () => {
		expect(reasons("cat <<EOF\nbody\nEOF", "bash")).toEqual(["a heredoc"]);
		expect(reasons("cat <<-'EOF'\n\tbody\n\tEOF", "bash")).toEqual(["a heredoc"]);
	});

	it("rejects nested command substitution but allows a single level", () => {
		expect(reasons("echo $(a $(b))", "bash")).toEqual(["a nested command substitution"]);
		expect(reasons("echo $(a `b`)", "bash")).toEqual(["a nested command substitution"]);
	});

	it("reports every violated rule once, in a stable order", () => {
		expect(
			reasons("if true; then for i in 1; do a | b | c | d; done; fi\ncat <<E\nx\nE", "bash"),
		).toEqual(["6 simple commands (limit 3)", "a for loop", "an if statement", "a heredoc"]);
	});

	it("fails open when the command does not parse cleanly", () => {
		expect(checkShellComplexity("if then fi ( a | b | c | d", "bash")).toEqual({
			rejected: false,
			parsed: false,
		});
	});
});

describe("checkShellComplexity (powershell)", () => {
	it("allows up to three simple commands across pipelines and chains", () => {
		for (const command of [
			"Get-ChildItem",
			'Get-ChildItem | Where-Object Name -like "*.ts" | Select-Object -First 3',
			"git status; git diff --stat",
			"bun install && bun test",
			"Write-Output $(Get-Date)",
			'Write-Output "now: $(Get-Date)"',
			"$x = 5",
		]) {
			expect(checkShellComplexity(command, "powershell")).toEqual({
				rejected: false,
				parsed: true,
			});
		}
	});

	it("rejects more than three simple commands, counting script blocks and subexpressions", () => {
		expect(reasons("a | b | c | d", "powershell")).toEqual(["4 simple commands (limit 3)"]);
		expect(reasons("a; b && c; d", "powershell")).toEqual(["4 simple commands (limit 3)"]);
		expect(reasons("Get-Item | ForEach-Object { a; b; c }", "powershell")).toEqual([
			"5 simple commands (limit 3)",
		]);
	});

	it("rejects loops, conditionals, switch, and function definitions", () => {
		expect(reasons("foreach ($x in 1..3) { $x }", "powershell")).toEqual(["a foreach loop"]);
		expect(reasons("for ($i=0; $i -lt 3; $i++) { $i }", "powershell")).toEqual(["a for loop"]);
		expect(reasons("while ($true) { }", "powershell")).toEqual(["a while loop"]);
		expect(reasons("do { $x++ } until ($x -gt 3)", "powershell")).toEqual(["a do loop"]);
		expect(reasons("do { $x++ } while ($x -lt 3)", "powershell")).toEqual(["a do loop"]);
		expect(reasons("if ($a) { $b }", "powershell")).toEqual(["an if statement"]);
		expect(reasons("switch ($x) { 1 { $y } }", "powershell")).toEqual(["a switch statement"]);
		expect(reasons("function f { $x }", "powershell")).toEqual(["a function definition"]);
	});

	it("rejects here-strings as the heredoc equivalent", () => {
		expect(reasons('$x = @"\nbody\n"@', "powershell")).toEqual(["a here-string"]);
		expect(reasons("$x = @'\nbody\n'@", "powershell")).toEqual(["a here-string"]);
	});

	it("rejects nested subexpressions but allows a single level", () => {
		expect(reasons("Write-Output $(a $(b))", "powershell")).toEqual([
			"a nested command substitution",
		]);
		expect(reasons('Write-Output "$(a "$(b)")"', "powershell")).toEqual([
			"a nested command substitution",
		]);
	});

	it("fails open when the command does not parse cleanly", () => {
		expect(checkShellComplexity("if ( { a | b | c | d", "powershell")).toEqual({
			rejected: false,
			parsed: false,
		});
	});

	it("summarizes a PowerShell command", () => {
		expect(analyzePowerShellCommand("a | b; foreach ($x in 1) { c }")).toMatchObject({
			parsed: true,
			hasSyntaxError: false,
			commandCount: 3,
		});
	});
});

describe("checkShellComplexity (cmd)", () => {
	it("allows up to three simple commands across pipes and lists", () => {
		expect(checkShellComplexity("cd src && dir /b | find x", "cmd")).toEqual({
			rejected: false,
			parsed: true,
		});
		expect(checkShellComplexity("set X=1 & echo %X%", "cmd")).toEqual({
			rejected: false,
			parsed: true,
		});
	});

	it("rejects more than three simple commands, set included", () => {
		expect(reasons("set X=1 & a & b & c", "cmd")).toEqual([
			`4 simple commands (limit ${MAX_SHELL_SIMPLE_COMMANDS})`,
		]);
		expect(reasons("(a & b) && (c | d)", "cmd")).toEqual(["4 simple commands (limit 3)"]);
	});

	it("rejects for, if, labels, goto, and call :label", () => {
		expect(reasons("for %f in (*.ts) do type %f", "cmd")).toEqual(["a for loop"]);
		expect(reasons("if exist x.txt type x.txt", "cmd")).toEqual(["an if statement"]);
		expect(reasons(":top", "cmd")).toEqual(["a label"]);
		expect(reasons("goto end", "cmd")).toEqual(["a goto"]);
		expect(reasons("call :sub", "cmd")).toEqual(["a call :label subroutine"]);
		expect(reasons("call build.cmd", "cmd")).toEqual([]);
	});

	it("ignores operators inside quotes, escapes, and comments", () => {
		expect(reasons('echo "a & b & c & d"', "cmd")).toEqual([]);
		expect(reasons("echo a ^& b ^& c ^& d", "cmd")).toEqual([]);
		expect(reasons("rem a & b & c & d", "cmd")).toEqual([]);
	});

	it("fails open on lines outside the grammar", () => {
		for (const command of ["(a & b & c & d", "a\nb & c & d & e", "if a b c & d & e & f"]) {
			expect(checkShellComplexity(command, "cmd")).toEqual({ rejected: false, parsed: false });
		}
	});
});

describe("checkShellComplexity fail-open", () => {
	it("fails open on input the analyzers refuse to parse", () => {
		const oversized = `for i in 1; do :; done; ${"x".repeat(MAX_BASH_ANALYSIS_INPUT_LENGTH)}`;
		expect(checkShellComplexity(oversized, "bash")).toEqual({ rejected: false, parsed: false });
		const oversizedPs = `foreach ($x in 1) { }; ${"x".repeat(MAX_BASH_ANALYSIS_INPUT_LENGTH)}`;
		expect(checkShellComplexity(oversizedPs, "powershell")).toEqual({
			rejected: false,
			parsed: false,
		});
	});

	it("reports PowerShell unparsed when its grammar native addon cannot load", () => {
		// The analyzer memoizes its parser module-wide, so probe in a fresh process.
		const script = [
			'const g = require("./src/tree-sitter-grammars.ts");',
			'g.setTreeSitterLoadersForTesting({ grammars: { powershell: () => { throw new Error("no addon"); } } });',
			'const { checkShellComplexity } = require("./src/shell-complexity.ts");',
			'console.log(JSON.stringify(checkShellComplexity("foreach ($x in 1) { }", "powershell")));',
		].join("\n");
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd: join(import.meta.dir, "../.."),
		});
		const lastLine = result.stdout.toString().trim().split("\n").at(-1) ?? "";
		expect(JSON.parse(lastLine)).toEqual({ rejected: false, parsed: false });
	});
});
