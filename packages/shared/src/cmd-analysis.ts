/**
 * cmd.exe command-line analysis for the #170 complexity check.
 *
 * A hand-written scanner and recursive-descent parser for the text cmd.exe
 * receives after `/c` (the same text `cmd /d /s /c "…"` runs once `/s` has
 * removed its outer quote pair). It builds a small syntax tree and reduces it
 * to the counts {@link checkShellComplexity} consumes. It never throws: input
 * it does not understand yields `parsed: false` or `hasSyntaxError: true`, and
 * the caller runs the command unanalysed.
 *
 * Accepted grammar (operators bind loosest first, all left-associative):
 *
 *   line      := [ sequence ] EOF
 *   sequence  := or-list { "&" or-list } [ "&" ]
 *   or-list   := and-list { "||" and-list }
 *   and-list  := pipeline { "&&" pipeline }
 *   pipeline  := primary { "|" primary }
 *   primary   := { "@" } ( group | if | for | comment | simple )
 *   group     := "(" sequence ")" { redirect }
 *   if        := IF [ "/i" ] [ "not" ] condition sequence [ "else" sequence ]
 *   condition := ( "errorlevel" | "exist" | "defined" | "cmdextversion" ) word
 *              | word "==" word | word ( "equ"|"neq"|"lss"|"leq"|"gtr"|"geq" ) word
 *   for       := FOR { option } variable "in" "(" set ")" "do" sequence
 *   comment   := ( REM | "::" ) <rest of the line>
 *
 * Keywords (IF, FOR, REM, and the GOTO and CALL command names) match
 * case-insensitively up to the first `/`, `,`, `;`, `=`, `(`, blank, or
 * operator, as cmd.exe ends a built-in's name there: `for/f` is `for` with
 * option `/f`, `if/i` is `if` with `/i`, and `for,%i` is `for` with `%i`.
 * GOTO and CALL also end at `:` (`goto:eof`, `call:label`). A word that only
 * starts with a keyword (`format`, `ifconfig`, `forfiles`, `callx`, `remove`)
 * is a plain command.
 *   simple    := { word | redirect }+         (`:name` first word = label)
 *   redirect  := [ digit ] ( ">" | ">>" | "<" ) ( "&" digit | word )
 *   word      := { char | '"' … '"' | "^" char | "%" name [ ":" … ] "%" }+
 *
 * The body of `if` and `for` is a whole sequence, as in cmd.exe:
 * `if x==y a & b` runs both `a` and `b` conditionally. `else` is only
 * recognised after a parenthesised body, because a simple command swallows
 * the word. `(` opens a group only where a command starts, and `)` closes one
 * only inside a group; elsewhere both are ordinary characters. `%VAR%` and
 * `!VAR!` stay opaque inside words (delayed `!VAR!` expands after parsing, so
 * it never hides an operator); `%x` and `%%x` loop variables are plain text.
 *
 * Fails open (`parsed: false`) on newlines inside the line, NUL, and input
 * longer than cmd.exe's 8191-character limit. Reports `hasSyntaxError` on
 * anything else outside the grammar: an unbalanced group, an empty command
 * around an operator, a dangling `^`, an unrecognised `if` condition, a
 * malformed `for`, or nesting deeper than {@link MAX_CMD_NESTING}.
 */

import type { ShellCommandFacts } from "./bash-analysis.js";

export type CmdOperator = "&" | "&&" | "||" | "|";

export interface CmdRedirect {
	op: ">" | ">>" | "<";
	/** Explicit handle (`2` in `2>err.txt`), when given. */
	handle?: string;
	/** Target word, or `&N` for a handle duplication such as `2>&1`. */
	target: string;
}

export type CmdNode =
	| { type: "command"; words: string[]; redirects: CmdRedirect[] }
	| { type: "comment"; text: string }
	| { type: "group"; body: CmdNode; redirects: CmdRedirect[] }
	| { type: "binary"; op: CmdOperator; left: CmdNode; right: CmdNode }
	| { type: "if"; condition: string[]; then: CmdNode; else: CmdNode | null }
	| { type: "for"; options: string[]; variable: string; set: string; body: CmdNode };

export type CmdParseResult =
	{ ok: true; ast: CmdNode | null } | { ok: false; kind: "unsupported" | "syntax"; reason: string };

/** cmd.exe rejects longer command lines itself. */
export const MAX_CMD_ANALYSIS_INPUT_LENGTH = 8191;

/** Deepest nesting of groups, `if`, and `for` the parser follows. */
export const MAX_CMD_NESTING = 64;

/** Operator levels, loosest first. */
const LEVELS: readonly CmdOperator[] = ["&", "||", "&&", "|"];

const IF_UNARY = new Set(["errorlevel", "exist", "defined", "cmdextversion"]);

/** Letters that may start a keyword. */
const KEYWORD = /[A-Za-z]+/y;
/** Characters that end a built-in's name, besides blanks and operators. */
const KEYWORD_END = new Set(["/", ",", ";", "=", "(", ")", " ", "\t", "&", "|", "<", ">"]);
const KEYWORDS = new Set(["if", "for", "rem", "goto", "call"]);

/**
 * The lowercased keyword at `start`, when the letters there spell one and the
 * next character ends a built-in's name; `null` otherwise.
 */
function keywordAt(text: string, start = 0): string | null {
	KEYWORD.lastIndex = start;
	const match = KEYWORD.exec(text);
	if (!match) return null;
	const keyword = match[0].toLowerCase();
	if (!KEYWORDS.has(keyword)) return null;
	const next = text[start + keyword.length];
	if (next === undefined || KEYWORD_END.has(next)) return keyword;
	if (next === ":" && (keyword === "goto" || keyword === "call")) return keyword;
	return null;
}
const IF_COMPARISON = new Set(["equ", "neq", "lss", "leq", "gtr", "geq"]);

/** `%NAME%` or `%NAME:modifier%`, kept opaque inside a word. */
const PERCENT_VARIABLE = /%[A-Za-z_][\w#$@.-]*(?::[^%]*)?%/y;

class CmdSyntaxError extends Error {}

class CmdParser {
	private pos = 0;
	private groupDepth = 0;
	private nesting = 0;

	constructor(private readonly src: string) {}

	parseLine(): CmdNode | null {
		this.skipBlanks();
		if (this.atEnd()) return null;
		const ast = this.parseLevel(0);
		this.skipBlanks();
		if (!this.atEnd()) this.fail(`unexpected text at ${this.pos}`);
		return ast;
	}

	private fail(reason: string): never {
		throw new CmdSyntaxError(reason);
	}

	private peek(offset = 0): string {
		return this.src[this.pos + offset] ?? "";
	}

	private atEnd(): boolean {
		return this.pos >= this.src.length;
	}

	private skipBlanks(): void {
		while (this.peek() === " " || this.peek() === "\t") this.pos++;
	}

	private peekOperator(): CmdOperator | null {
		const c = this.peek();
		if (c === "&") return this.peek(1) === "&" ? "&&" : "&";
		if (c === "|") return this.peek(1) === "|" ? "||" : "|";
		return null;
	}

	/** End of the enclosing sequence: end of input, or `)` inside a group. */
	private atSequenceEnd(): boolean {
		return this.atEnd() || (this.peek() === ")" && this.groupDepth > 0);
	}

	private parseLevel(level: number): CmdNode {
		if (level === LEVELS.length) return this.parsePrimary();
		let left = this.parseLevel(level + 1);
		for (;;) {
			this.skipBlanks();
			const op = this.peekOperator();
			if (op !== LEVELS[level]) return left;
			this.pos += op.length;
			if (op === "&") {
				this.skipBlanks();
				if (this.atSequenceEnd()) return left;
			}
			const right = this.parseLevel(level + 1);
			left = { type: "binary", op, left, right };
		}
	}

	private parsePrimary(): CmdNode {
		if (++this.nesting > MAX_CMD_NESTING) this.fail("nesting too deep");
		try {
			this.skipBlanks();
			while (this.peek() === "@") {
				this.pos++;
				this.skipBlanks();
			}
			if (this.atSequenceEnd() || this.peekOperator()) this.fail(`missing command at ${this.pos}`);
			if (this.peek() === "(") return this.parseGroup();
			if (this.src.startsWith("::", this.pos)) return this.parseComment();
			const keyword = keywordAt(this.src, this.pos);
			if (keyword === "rem") return this.parseComment();
			if (keyword === "if" || keyword === "for") {
				this.pos += keyword.length;
				// `,` `;` `=` separate a keyword from its arguments like a blank.
				while (/[ \t,;=]/.test(this.peek()) && !this.atEnd()) this.pos++;
				return keyword === "if" ? this.parseIf() : this.parseFor();
			}
			return this.parseSimple();
		} finally {
			this.nesting--;
		}
	}

	private parseComment(): CmdNode {
		const text = this.src.slice(this.pos);
		this.pos = this.src.length;
		return { type: "comment", text };
	}

	private parseGroup(): CmdNode {
		this.pos++;
		this.groupDepth++;
		this.skipBlanks();
		if (this.peek() === ")") this.fail("empty group");
		const body = this.parseLevel(0);
		this.skipBlanks();
		if (this.peek() !== ")") this.fail("unclosed group");
		this.pos++;
		this.groupDepth--;
		const redirects: CmdRedirect[] = [];
		for (;;) {
			this.skipBlanks();
			if (!this.tryRedirect(redirects)) break;
		}
		return { type: "group", body, redirects };
	}

	private parseSimple(): CmdNode {
		const words: string[] = [];
		const redirects: CmdRedirect[] = [];
		for (;;) {
			this.skipBlanks();
			if (this.atSequenceEnd() || this.peekOperator()) break;
			if (this.tryRedirect(redirects)) continue;
			words.push(this.readWord());
		}
		if (words.length === 0) this.fail("redirection without a command");
		return { type: "command", words, redirects };
	}

	/** Next blank-delimited word, or a syntax error when there is none. */
	private requireWord(what: string): string {
		this.skipBlanks();
		const word = this.readWord();
		if (word === "") this.fail(`missing ${what}`);
		return word;
	}

	private parseIf(): CmdNode {
		const condition: string[] = [];
		const next = () => {
			const word = this.requireWord("if condition");
			condition.push(word);
			return word;
		};
		let word = next();
		if (word.toLowerCase() === "/i") word = next();
		if (word.toLowerCase() === "not") word = next();
		if (IF_UNARY.has(word.toLowerCase())) {
			next();
		} else if (word.includes("==")) {
			if (word.endsWith("==")) next();
		} else {
			const op = next();
			if (op === "==" || IF_COMPARISON.has(op.toLowerCase())) next();
			else if (!op.startsWith("==")) this.fail("unrecognised if condition");
		}
		const then = this.parseLevel(0);
		this.skipBlanks();
		const beforeElse = this.pos;
		if (this.readWord().toLowerCase() === "else") {
			return { type: "if", condition, then, else: this.parseLevel(0) };
		}
		this.pos = beforeElse;
		return { type: "if", condition, then, else: null };
	}

	private parseFor(): CmdNode {
		const options: string[] = [];
		let word = this.requireWord("for variable");
		while (word.startsWith("/")) {
			options.push(word);
			const flag = word.toLowerCase();
			if (flag === "/f" || flag === "/r") {
				// Optional argument: the `/f` option string or the `/r` root.
				this.skipBlanks();
				const before = this.pos;
				const argument = this.readWord();
				if (argument !== "" && !argument.startsWith("%")) options.push(argument);
				else this.pos = before;
			}
			word = this.requireWord("for variable");
		}
		if (!/^%%?[^%\s]$/.test(word)) this.fail("malformed for variable");
		if (this.requireWord("for in").toLowerCase() !== "in") this.fail("for without in");
		this.skipBlanks();
		if (this.peek() !== "(") this.fail("for without a set");
		const set = this.readSet();
		if (this.requireWord("for do").toLowerCase() !== "do") this.fail("for without do");
		return { type: "for", options, variable: word, set, body: this.parseLevel(0) };
	}

	/** The `( … )` set of a `for`, up to the first unquoted, unescaped `)`. */
	private readSet(): string {
		const start = ++this.pos;
		let quoted = false;
		while (!this.atEnd()) {
			const c = this.peek();
			if (c === '"') quoted = !quoted;
			else if (!quoted && c === "^") this.pos++;
			else if (!quoted && c === ")") {
				this.pos++;
				return this.src.slice(start, this.pos - 1);
			}
			this.pos++;
		}
		return this.fail("unclosed for set");
	}

	private tryRedirect(redirects: CmdRedirect[]): boolean {
		let p = this.pos;
		let handle: string | undefined;
		const first = this.src[p] ?? "";
		const second = this.src[p + 1] ?? "";
		if (first >= "0" && first <= "9" && (second === ">" || second === "<")) {
			handle = first;
			p++;
		}
		const c = this.src[p];
		if (c !== ">" && c !== "<") return false;
		let op: CmdRedirect["op"] = c;
		p++;
		if (c === ">" && this.src[p] === ">") {
			op = ">>";
			p++;
		}
		this.pos = p;
		let target: string;
		if (this.peek() === "&") {
			const digit = this.peek(1);
			if (!(digit >= "0" && digit <= "9") || digit === "")
				this.fail("malformed handle duplication");
			target = `&${digit}`;
			this.pos += 2;
		} else {
			target = this.requireWord("redirection target");
		}
		redirects.push(handle === undefined ? { op, target } : { op, handle, target });
		return true;
	}

	/** One word; may be empty when the scanner sits on a delimiter. */
	private readWord(): string {
		const start = this.pos;
		let quoted = false;
		while (!this.atEnd()) {
			const c = this.peek();
			if (quoted) {
				if (c === '"') quoted = false;
				this.pos++;
			} else if (c === '"') {
				quoted = true;
				this.pos++;
			} else if (c === "^") {
				if (this.pos + 1 >= this.src.length) this.fail("dangling ^ escape");
				this.pos += 2;
			} else if (c === "%") {
				PERCENT_VARIABLE.lastIndex = this.pos;
				this.pos = PERCENT_VARIABLE.test(this.src) ? PERCENT_VARIABLE.lastIndex : this.pos + 1;
			} else if (
				c === " " ||
				c === "\t" ||
				c === "&" ||
				c === "|" ||
				c === "<" ||
				c === ">" ||
				(c === ")" && this.groupDepth > 0)
			) {
				break;
			} else {
				this.pos++;
			}
		}
		return this.src.slice(start, this.pos);
	}
}

/** Parse a cmd.exe command line. Never throws. */
export function parseCmdCommand(command: string): CmdParseResult {
	const line = command.replace(/\r?\n$/, "");
	if (line.length > MAX_CMD_ANALYSIS_INPUT_LENGTH) {
		return { ok: false, kind: "unsupported", reason: "longer than cmd.exe accepts" };
	}
	if (/[\r\n\0]/.test(line)) {
		return { ok: false, kind: "unsupported", reason: "multi-line or NUL input" };
	}
	try {
		return { ok: true, ast: new CmdParser(line).parseLine() };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return { ok: false, kind: "syntax", reason };
	}
}

export interface CmdCommandAnalysis {
	/** False when the line is outside what the parser handles; every count is then zero. */
	parsed: boolean;
	/** True when the line breaks the accepted grammar; every count is then zero. */
	hasSyntaxError: boolean;
	/** Commands that run, `goto` and `call` included; comments and labels excluded. */
	commandCount: number;
	/** Distinct of `for`, `if`, `label`, `goto`, `call_label` in first-appearance order. */
	controlFlowTypes: string[];
	/** Every command node, for construct-specific complexity guidance (#700). */
	commands: ShellCommandFacts[];
}

function unquoteCmdWord(word: string): string {
	return word.length >= 2 && word.startsWith('"') && word.endsWith('"') ? word.slice(1, -1) : word;
}

function cmdCommandFacts(node: { words: string[]; redirects: CmdRedirect[] }): ShellCommandFacts {
	const rawArgs = node.words.slice(1);
	return {
		name: unquoteCmdWord(node.words[0] ?? ""),
		args: rawArgs.map(unquoteCmdWord),
		rawArgs,
		writesFile: node.redirects.some(
			(r) => r.op !== "<" && !r.target.startsWith("&") && r.target.toLowerCase() !== "nul",
		),
		heredoc: false,
	};
}

function commandControlFlow(words: readonly string[]): string | null {
	const first = words[0] ?? "";
	if (first.startsWith(":")) return "label";
	const keyword = keywordAt(first);
	if (keyword === "goto") return "goto";
	if (keyword === "call") {
		const rest = first.slice(keyword.length).replace(/^[,;=]+/, "");
		const target = rest === "" ? (words[1] ?? "") : rest;
		if (target.startsWith(":")) return "call_label";
	}
	return null;
}

/** Summarize a cmd.exe command line. Never throws. */
export function analyzeCmdCommand(command: string): CmdCommandAnalysis {
	const result = parseCmdCommand(command);
	if (!result.ok) {
		return {
			parsed: result.kind === "syntax",
			hasSyntaxError: result.kind === "syntax",
			commandCount: 0,
			controlFlowTypes: [],
			commands: [],
		};
	}
	let commandCount = 0;
	const commands: ShellCommandFacts[] = [];
	const controlFlowTypes: string[] = [];
	const note = (type: string) => {
		if (!controlFlowTypes.includes(type)) controlFlowTypes.push(type);
	};
	// Explicit stack: a long `a & b & …` chain is a deep left spine.
	const pending: CmdNode[] = result.ast ? [result.ast] : [];
	while (pending.length > 0) {
		const node = pending.pop() as CmdNode;
		switch (node.type) {
			case "command": {
				const flow = commandControlFlow(node.words);
				if (flow) note(flow);
				if (flow !== "label") commandCount++;
				commands.push(cmdCommandFacts(node));
				break;
			}
			case "comment":
				break;
			case "group":
				pending.push(node.body);
				break;
			case "binary":
				pending.push(node.right, node.left);
				break;
			case "if":
				note("if");
				if (node.else) pending.push(node.else);
				pending.push(node.then);
				break;
			case "for":
				note("for");
				pending.push(node.body);
				break;
		}
	}
	return { parsed: true, hasSyntaxError: false, commandCount, controlFlowTypes, commands };
}
