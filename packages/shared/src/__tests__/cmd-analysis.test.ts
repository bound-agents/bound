import { describe, expect, it } from "bun:test";
import {
	analyzeCmdCommand,
	type CmdNode,
	MAX_CMD_ANALYSIS_INPUT_LENGTH,
	MAX_CMD_NESTING,
	parseCmdCommand,
} from "../cmd-analysis";

/** Compact S-expression of a tree, for asserting structure and precedence. */
function render(node: CmdNode | null): string {
	if (!node) return "()";
	switch (node.type) {
		case "command": {
			const redirects = node.redirects.map((r) => `${r.handle ?? ""}${r.op}${r.target}`);
			return [...node.words, ...redirects].join(" ");
		}
		case "comment":
			return "#";
		case "group":
			return `{${render(node.body)}}${node.redirects.map((r) => `${r.op}${r.target}`).join("")}`;
		case "binary":
			return `(${node.op} ${render(node.left)} ${render(node.right)})`;
		case "if":
			return `(if [${node.condition.join(" ")}] ${render(node.then)}${node.else ? ` else ${render(node.else)}` : ""})`;
		case "for":
			return `(for ${[...node.options, node.variable].join(" ")} [${node.set}] ${render(node.body)})`;
	}
}

function tree(command: string): string {
	const result = parseCmdCommand(command);
	if (!result.ok) throw new Error(`expected a parse: ${result.reason}`);
	return render(result.ast);
}

function syntaxError(command: string): boolean {
	const result = parseCmdCommand(command);
	return !result.ok && result.kind === "syntax";
}

function count(command: string): number {
	const analysis = analyzeCmdCommand(command);
	expect(analysis.parsed).toBe(true);
	expect(analysis.hasSyntaxError).toBe(false);
	return analysis.commandCount;
}

function flow(command: string): string[] {
	return analyzeCmdCommand(command).controlFlowTypes;
}

describe("parseCmdCommand operators", () => {
	it("splits on & and && and pipes on | and ||", () => {
		expect(tree("a & b")).toBe("(& a b)");
		expect(tree("a && b")).toBe("(&& a b)");
		expect(tree("a | b")).toBe("(| a b)");
		expect(tree("a || b")).toBe("(|| a b)");
		expect(tree("a&b&&c|d||e")).toBe("(& a (|| (&& b (| c d)) e))");
	});

	it("binds | tightest, then &&, then ||, then & loosest", () => {
		expect(tree("a | b && c")).toBe("(&& (| a b) c)");
		expect(tree("a && b | c")).toBe("(&& a (| b c))");
		expect(tree("a || b && c")).toBe("(|| a (&& b c))");
		expect(tree("a && b || c")).toBe("(|| (&& a b) c)");
		expect(tree("a || b & c")).toBe("(& (|| a b) c)");
		expect(tree("a & b || c")).toBe("(& a (|| b c))");
	});

	it("associates to the left", () => {
		expect(tree("a & b & c")).toBe("(& (& a b) c)");
		expect(tree("a | b | c")).toBe("(| (| a b) c)");
	});

	it("allows a trailing & but no other dangling operator", () => {
		expect(tree("a &")).toBe("a");
		expect(syntaxError("a &&")).toBe(true);
		expect(syntaxError("a |")).toBe(true);
		expect(syntaxError("& a")).toBe(true);
		expect(syntaxError("a & & b")).toBe(true);
	});
});

describe("parseCmdCommand groups", () => {
	it("groups with parentheses", () => {
		expect(tree("( a & b ) && c")).toBe("(&& {(& a b)} c)");
		expect(tree("(a | (b & c))")).toBe("{(| a {(& b c)})}");
		expect(tree("(a & b) > out.txt")).toBe("{(& a b)}>out.txt");
	});

	it("treats parentheses as text where no group opens or closes", () => {
		expect(tree("echo (hi) & b")).toBe("(& echo (hi) b)");
		expect(tree("echo a) b")).toBe("echo a) b");
		expect(tree("(echo a^) b)")).toBe("{echo a^) b}");
	});

	it("rejects unbalanced or empty groups as syntax errors", () => {
		expect(syntaxError("(a & b")).toBe(true);
		expect(syntaxError("()")).toBe(true);
		expect(syntaxError("(a) b")).toBe(true);
	});
});

describe("parseCmdCommand control flow", () => {
	it("parses if conditions and takes the rest of the line as the body", () => {
		expect(tree("if exist x.txt type x.txt")).toBe("(if [exist x.txt] type x.txt)");
		expect(tree("if /i not %A%==b echo y & echo z")).toBe("(if [/i not %A%==b] (& echo y echo z))");
		expect(tree("if a == b c")).toBe("(if [a == b] c)");
		expect(tree("if a== b c")).toBe("(if [a== b] c)");
		expect(tree("if a ==b c")).toBe("(if [a ==b] c)");
		expect(tree("if 3 GTR 2 c")).toBe("(if [3 GTR 2] c)");
		expect(tree('if "a b"=="a b" c')).toBe('(if ["a b"=="a b"] c)');
		expect(tree("if not errorlevel 1 c")).toBe("(if [not errorlevel 1] c)");
		expect(tree("if defined PATH c")).toBe("(if [defined PATH] c)");
	});

	it("recognises else only after a parenthesised body", () => {
		expect(tree("if a==b (c) else (d & e)")).toBe("(if [a==b] {c} else {(& d e)})");
		expect(tree("if a==b c else d")).toBe("(if [a==b] c else d)");
		expect(tree("(if a==b (c) else (d)) & e")).toBe("(& {(if [a==b] {c} else {d})} e)");
	});

	it("parses for with %x and %%x variables, options, and a whole-line body", () => {
		expect(tree("for %f in (*.ts) do type %f")).toBe("(for %f [*.ts] type %f)");
		expect(tree("for %%f in (a b) do echo %%f & echo done")).toBe(
			"(for %%f [a b] (& echo %%f echo done))",
		);
		expect(tree('for /f "tokens=1,2 delims=," %a in (data.csv) do echo %a')).toBe(
			'(for /f "tokens=1,2 delims=," %a [data.csv] echo %a)',
		);
		expect(tree("for /r src %x in (*.js) do echo %x")).toBe("(for /r src %x [*.js] echo %x)");
		expect(tree("for /l %i in (1,1,5) do echo %i")).toBe("(for /l %i [1,1,5] echo %i)");
		expect(tree('for %x in ("a)b") do echo %x')).toBe('(for %x ["a)b"] echo %x)');
	});

	it("reports a malformed if or for as a syntax error", () => {
		expect(syntaxError("if")).toBe(true);
		expect(syntaxError("if a b c")).toBe(true);
		expect(syntaxError("for %x (a) do b")).toBe(true);
		expect(syntaxError("for %x in a do b")).toBe(true);
		expect(syntaxError("for %x in (a b do c")).toBe(true);
		expect(syntaxError("for %x in (a) b")).toBe(true);
		expect(syntaxError("for xyz in (a) do b")).toBe(true);
	});

	it("classifies labels, goto, and call :label", () => {
		expect(flow(":loop")).toEqual(["label"]);
		expect(flow("echo a & :done")).toEqual(["label"]);
		expect(flow("goto end")).toEqual(["goto"]);
		expect(flow("goto:eof")).toEqual(["goto"]);
		expect(flow("call :sub arg")).toEqual(["call_label"]);
		expect(flow("call:sub")).toEqual(["call_label"]);
		expect(flow("call build.cmd")).toEqual([]);
		expect(flow("for %x in (a) do if %x==a goto end")).toEqual(["for", "if", "goto"]);
	});

	it("ends a keyword at / , ; = ( and parses the rest as its arguments", () => {
		expect(tree("for/f %i in (a) do echo %i")).toBe("(for /f %i [a] echo %i)");
		expect(flow("for/f %i in (a) do echo %i")).toEqual(["for"]);
		expect(tree("if/i a==a echo x")).toBe("(if [/i a==a] echo x)");
		expect(flow("if/i a==a echo x")).toEqual(["if"]);
		expect(tree("for,%i in (a) do echo %i")).toBe("(for %i [a] echo %i)");
		expect(flow("for,%i in (a) do echo %i")).toEqual(["for"]);
		expect(tree("IF/I A==a echo x")).toBe("(if [/I A==a] echo x)");
		expect(flow("IF/I A==a echo x")).toEqual(["if"]);
		expect(tree("FOR;%i in (a) do echo %i")).toBe("(for %i [a] echo %i)");
		expect(flow("goto:eof")).toEqual(["goto"]);
		expect(flow("GOTO/x end")).toEqual(["goto"]);
		expect(flow("call:label")).toEqual(["call_label"]);
		expect(flow("CALL,:label")).toEqual(["call_label"]);
		expect(tree("rem/comment & a & b & c")).toBe("#");
		expect(count("rem/comment & a & b & c")).toBe(0);
	});

	it("fails open when a keyword's remainder does not parse", () => {
		expect(syntaxError("for/f")).toBe(true);
		expect(syntaxError("if/i")).toBe(true);
		expect(syntaxError("for,x in (a) do b")).toBe(true);
	});

	it("keeps words that only start with a keyword as plain commands", () => {
		for (const command of ["format c:", "ifconfig", "forfiles /p .", "callx :y", "remove x"]) {
			expect(tree(command)).toBe(command);
			expect(flow(command)).toEqual([]);
			expect(count(command)).toBe(1);
		}
		expect(count("remove a & b")).toBe(2);
		expect(flow("gotox end")).toEqual([]);
	});
});

describe("parseCmdCommand words", () => {
	it("parses redirections, including handles and duplication", () => {
		expect(tree("dir > out.txt")).toBe("dir >out.txt");
		expect(tree("dir >> out.txt 2>&1")).toBe("dir >>out.txt 2>&1");
		expect(tree("sort < in.txt > out.txt")).toBe("sort <in.txt >out.txt");
		expect(tree("> out.txt echo hi")).toBe("echo hi >out.txt");
		expect(tree("dir 2>nul | find x")).toBe("(| dir 2>nul find x)");
		expect(tree("echo a2>x")).toBe("echo a2 >x");
		expect(syntaxError("dir >")).toBe(true);
		expect(syntaxError("dir >&x")).toBe(true);
		expect(syntaxError("> out.txt")).toBe(true);
	});

	it("keeps operators inside quotes and after ^ as text", () => {
		expect(tree('echo "a & b | c" & d')).toBe('(& echo "a & b | c" d)');
		expect(tree("echo a ^& b ^| c")).toBe("echo a ^& b ^| c");
		expect(tree('echo "unterminated & b')).toBe('echo "unterminated & b');
		expect(syntaxError("echo a^")).toBe(true);
	});

	it("keeps %VAR% and %VAR:x=y% opaque and leaves %x, %%x, and !VAR! as text", () => {
		expect(tree("echo %PATH% & b")).toBe("(& echo %PATH% b)");
		expect(tree("echo %X:&=and%")).toBe("echo %X:&=and%");
		expect(tree("echo 50% & echo 60%")).toBe("(& echo 50% echo 60%)");
		expect(tree("echo %~dp0 & echo %1")).toBe("(& echo %~dp0 echo %1)");
		expect(tree("echo !VAR! & echo !X:a=b!")).toBe("(& echo !VAR! echo !X:a=b!)");
		expect(count("echo !a! & b")).toBe(2);
	});

	it("splits set X=1 & b into two commands", () => {
		expect(tree("set X=1 & b")).toBe("(& set X=1 b)");
		expect(tree("set X=1&b")).toBe("(& set X=1 b)");
		expect(tree('set "X=1 & 2" & b')).toBe('(& set "X=1 & 2" b)');
		expect(tree("set X=1 ^& 2")).toBe("set X=1 ^& 2");
		expect(count("set X=1 & b & c & d")).toBe(4);
	});

	it("treats rem and :: as comments that run to the end of the line", () => {
		expect(tree("rem a & b & c & d")).toBe("#");
		expect(tree(":: a & b")).toBe("#");
		expect(tree("a & rem b & c")).toBe("(& a #)");
		expect(count("a & :: b & c & d & e")).toBe(1);
		expect(flow(":: comment")).toEqual([]);
		expect(tree("remark & b")).toBe("(& remark b)");
	});

	it("strips @ echo-off prefixes", () => {
		expect(tree("@echo off & @@dir")).toBe("(& echo off dir)");
		expect(tree("@ (a & b)")).toBe("{(& a b)}");
		expect(tree("@if a==b c")).toBe("(if [a==b] c)");
	});
});

describe("analyzeCmdCommand", () => {
	it("counts every command, nested bodies included, and skips comments and labels", () => {
		expect(count("")).toBe(0);
		expect(count("dir")).toBe(1);
		expect(count("cd src && dir /b | find x")).toBe(3);
		expect(count("(a & b) && (c | d)")).toBe(4);
		expect(count("if a==b (c & d) else (e)")).toBe(3);
		expect(count("for %x in (1 2) do a %x & b")).toBe(2);
		expect(count(":label & a")).toBe(1);
		expect(count("goto x & call :y")).toBe(2);
	});

	it("reports control flow in first-appearance order", () => {
		expect(flow("if a==b for %x in (1) do :x")).toEqual(["if", "for", "label"]);
	});

	it("fails open on newlines, NUL, and over-long input", () => {
		for (const command of [
			"a\nb",
			"a\r\nb",
			"a\0b",
			"x".repeat(MAX_CMD_ANALYSIS_INPUT_LENGTH + 1),
		]) {
			expect(analyzeCmdCommand(command)).toEqual({
				parsed: false,
				hasSyntaxError: false,
				commandCount: 0,
				controlFlowTypes: [],
				commands: [],
			});
		}
		expect(count("dir\n")).toBe(1);
		expect(count("dir\r\n")).toBe(1);
	});

	it("reports syntax errors with zero counts", () => {
		expect(analyzeCmdCommand("(a & b & c & d")).toEqual({
			parsed: true,
			hasSyntaxError: true,
			commandCount: 0,
			controlFlowTypes: [],
			commands: [],
		});
	});

	it("gives up on nesting deeper than the limit without throwing", () => {
		const deep = `${"(".repeat(MAX_CMD_NESTING + 1)}a${")".repeat(MAX_CMD_NESTING + 1)}`;
		expect(syntaxError(deep)).toBe(true);
		const ok = `${"(".repeat(MAX_CMD_NESTING - 1)}a${")".repeat(MAX_CMD_NESTING - 1)}`;
		expect(count(ok)).toBe(1);
	});

	it("handles a long & chain without deep recursion", () => {
		const chain = Array.from({ length: 2000 }, () => "a").join("&");
		expect(count(chain)).toBe(2000);
	});
});
