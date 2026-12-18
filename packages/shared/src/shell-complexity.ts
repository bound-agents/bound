/**
 * Shell command complexity check for the boundless shell tool (#170, #699).
 *
 * This is tool-use pressure, NOT a security boundary: it rejects compound
 * shell scripts so the agent reaches for the dedicated file, search, and
 * process tools instead. It fails open — a grammar that cannot load, an input
 * the parser cannot handle, or a tree with syntax errors is always allowed.
 *
 * Rule (identical intent for bash, PowerShell, and cmd.exe): reject more than
 * {@link MAX_SHELL_SIMPLE_COMMANDS} simple commands in total (across pipelines,
 * lists, and substitutions), or any loop, conditional, case/switch, function
 * definition, heredoc/here-string, or nested command substitution. cmd.exe has
 * no heredocs, substitutions, or functions; its labels, `goto`, and
 * `call :label` subroutines are rejected in their place. bash and PowerShell
 * parse with tree-sitter; cmd.exe uses the in-house parser in cmd-analysis.ts.
 *
 * A script handed to another shell as one string (`bash -c`, `sh -c`,
 * `zsh -c`, `pwsh -Command`, `powershell -Command`, `Invoke-Expression`,
 * `cmd /c`) is parsed with the matching analyser. Wrapper invocations and
 * commands in all parsed scripts share one budget.
 * An inline interpreter program (`python3 -c`, `node -e`, `bun -e`,
 * `perl -e`, `ruby -e`) longer than {@link MAX_INLINE_INTERPRETER_BODY_LENGTH}
 * characters is rejected; short output filters pass.
 *
 * A rejection also names the constructs behind it (file writes, loops,
 * searches, …) so the caller can point at the specific dedicated tool (#700).
 */

import type Parser from "tree-sitter";
import {
	analyzeBashCommand,
	MAX_BASH_ANALYSIS_INPUT_LENGTH,
	redirectWritesFile,
	type ShellCommandFacts,
} from "./bash-analysis.js";
import { analyzeCmdCommand } from "./cmd-analysis.js";
import { createTreeSitterParser } from "./tree-sitter-grammars.js";

/** Shell grammars the complexity check understands. */
export type ShellComplexityDialect = "bash" | "powershell" | "cmd";

/** Simple commands allowed in one shell invocation. */
export const MAX_SHELL_SIMPLE_COMMANDS = 3;

/** Longest inline interpreter program (`python3 -c`, `node -e`, …) allowed. */
export const MAX_INLINE_INTERPRETER_BODY_LENGTH = 400;

/** Wrapped shells followed (`bash -c "sh -c '…'"`) before the rest is left unanalysed. */
const MAX_WRAPPED_SHELL_DEPTH = 4;

/**
 * What a rejected command was doing, so the rejection can name the dedicated
 * tool for it instead of the whole catalogue (#700).
 */
export type ShellComplexityConstruct =
	| "file-write"
	| "file-edit"
	| "interpreter-program"
	| "file-read"
	| "search"
	| "listing"
	| "loop"
	| "wrapped-shell";

/** Report order of {@link ShellComplexityConstruct}s. */
const SHELL_COMPLEXITY_CONSTRUCTS: readonly ShellComplexityConstruct[] = [
	"file-write",
	"file-edit",
	"interpreter-program",
	"file-read",
	"search",
	"listing",
	"loop",
	"wrapped-shell",
];

export type ShellComplexityVerdict =
	| {
			rejected: false;
			/** False when the check failed open (grammar unavailable or unparseable input). */
			parsed: boolean;
	  }
	| { rejected: true; reasons: string[]; constructs: ShellComplexityConstruct[] };

/** Control-flow node types per dialect, mapped to the phrase a rejection names. Order is report order. */
const BASH_CONTROL_FLOW: ReadonlyArray<readonly [string, string]> = [
	["for_statement", "a for loop"],
	["c_style_for_statement", "a for loop"],
	["while_statement", "a while/until loop"],
	["if_statement", "an if statement"],
	["case_statement", "a case statement"],
	["function_definition", "a function definition"],
];

const POWERSHELL_CONTROL_FLOW: ReadonlyArray<readonly [string, string]> = [
	["foreach_statement", "a foreach loop"],
	["for_statement", "a for loop"],
	["while_statement", "a while loop"],
	["do_statement", "a do loop"],
	["if_statement", "an if statement"],
	["switch_statement", "a switch statement"],
	["function_statement", "a function definition"],
];

const CMD_CONTROL_FLOW: ReadonlyArray<readonly [string, string]> = [
	["for", "a for loop"],
	["if", "an if statement"],
	["label", "a label"],
	["goto", "a goto"],
	["call_label", "a call :label subroutine"],
];

/** Control-flow node types (any dialect) that are loops. */
const LOOP_TYPES: ReadonlySet<string> = new Set([
	"for_statement",
	"c_style_for_statement",
	"while_statement",
	"foreach_statement",
	"do_statement",
	"for",
]);

const POWERSHELL_HERE_STRING_TYPES: ReadonlySet<string> = new Set([
	"expandable_here_string_literal",
	"verbatim_here_string_characters",
]);

export interface PowerShellCommandAnalysis {
	/** False when the parser could not run; every count is then zero. */
	parsed: boolean;
	/** True when the tree contains ERROR or MISSING nodes. */
	hasSyntaxError: boolean;
	/** `command` nodes: cmdlet, function, and native executable invocations. */
	commandCount: number;
	/** Distinct control-flow node types in first-appearance order. */
	controlFlowTypes: string[];
	/** Expandable (`@" "@`) and verbatim (`@' '@`) here-strings. */
	hereStringCount: number;
	/** Deepest nesting of `$( … )` subexpressions. */
	maxSubExpressionDepth: number;
	/** Every `command` node in source order, for construct-specific guidance. */
	commands: ShellCommandFacts[];
}

const POWERSHELL_CONTROL_FLOW_TYPES: ReadonlySet<string> = new Set(
	POWERSHELL_CONTROL_FLOW.map(([type]) => type),
);

let powerShellParser: Parser | undefined;

function emptyPowerShellAnalysis(): PowerShellCommandAnalysis {
	return {
		parsed: false,
		hasSyntaxError: false,
		commandCount: 0,
		controlFlowTypes: [],
		hereStringCount: 0,
		maxSubExpressionDepth: 0,
		commands: [],
	};
}

/** Strip one layer of PowerShell quoting from an argument's text. */
function unquotePowerShell(text: string): string {
	if (text.length >= 2) {
		if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
		if (text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1).replace(/`(.)/g, "$1");
	}
	return text;
}

function literalPowerShellName(node: Parser.SyntaxNode | null): string {
	if (!node) return "";
	if (node.type === "command_name") return node.text;
	const name = node.firstNamedChild;
	if (name?.type === "command_name") return name.text;
	if (name?.type !== "string_literal") return "";
	const quoted = name.firstNamedChild;
	if (quoted?.type === "expandable_string_literal" && quoted.namedChildCount > 0) return "";
	return unquotePowerShell(name.text);
}

function powerShellCommandFacts(node: Parser.SyntaxNode): ShellCommandFacts {
	const name = literalPowerShellName(node.childForFieldName("command_name"));
	const elements = node.childForFieldName("command_elements");
	const args: string[] = [];
	const rawArgs: string[] = [];
	let writesFile = false;
	for (const child of elements?.namedChildren ?? []) {
		if (child.type === "command_argument_sep") continue;
		if (child.type.includes("redirection")) {
			if (redirectWritesFile(child.text)) writesFile = true;
			continue;
		}
		rawArgs.push(child.text);
		args.push(unquotePowerShell(child.text));
	}
	return { name, args, rawArgs, writesFile, heredoc: false };
}

/** Summarize a PowerShell command string. Never throws. */
export function analyzePowerShellCommand(command: string): PowerShellCommandAnalysis {
	if (command.length > MAX_BASH_ANALYSIS_INPUT_LENGTH) return emptyPowerShellAnalysis();
	let root: Parser.SyntaxNode;
	try {
		powerShellParser ??= createTreeSitterParser("powershell");
		root = powerShellParser.parse(command).rootNode;
	} catch {
		return emptyPowerShellAnalysis();
	}

	let commandCount = 0;
	let hereStringCount = 0;
	let maxSubExpressionDepth = 0;
	const controlFlowTypes: string[] = [];
	const commands: ShellCommandFacts[] = [];
	const pending: Array<[Parser.SyntaxNode, number]> = [[root, 0]];
	try {
		while (pending.length > 0) {
			const entry = pending.pop();
			if (!entry) break;
			const [node, enclosingDepth] = entry;
			let depth = enclosingDepth;
			const type = node.type;
			if (type === "command") {
				commandCount++;
				commands.push(powerShellCommandFacts(node));
			} else if (POWERSHELL_CONTROL_FLOW_TYPES.has(type)) {
				if (!controlFlowTypes.includes(type)) controlFlowTypes.push(type);
			} else if (POWERSHELL_HERE_STRING_TYPES.has(type)) {
				hereStringCount++;
			} else if (type === "sub_expression") {
				depth++;
				maxSubExpressionDepth = Math.max(maxSubExpressionDepth, depth);
			}
			// Push in reverse so commands come out in source order.
			const children = node.namedChildren;
			for (let index = children.length - 1; index >= 0; index--) {
				const child = children[index];
				if (child) pending.push([child, depth]);
			}
		}
		return {
			parsed: true,
			hasSyntaxError: root.hasError,
			commandCount,
			controlFlowTypes,
			hereStringCount,
			maxSubExpressionDepth,
			commands,
		};
	} catch {
		return emptyPowerShellAnalysis();
	}
}

interface ComplexityFacts {
	commandCount: number;
	controlFlowTypes: readonly string[];
	heredocCount: number;
	hereStringCount: number;
	maxSubstitutionDepth: number;
	commands: readonly ShellCommandFacts[];
}

interface DialectRules {
	controlFlow: ReadonlyArray<readonly [string, string]>;
}

const DIALECT_RULES: Record<ShellComplexityDialect, DialectRules> = {
	bash: { controlFlow: BASH_CONTROL_FLOW },
	powershell: { controlFlow: POWERSHELL_CONTROL_FLOW },
	cmd: { controlFlow: CMD_CONTROL_FLOW },
};

/** Parse `command` in `dialect`; `null` when it does not parse cleanly. */
function analyzeFacts(command: string, dialect: ShellComplexityDialect): ComplexityFacts | null {
	if (dialect === "bash") {
		const analysis = analyzeBashCommand(command);
		if (!analysis.parsed || analysis.hasSyntaxError) return null;
		return {
			commandCount: analysis.commandCount,
			controlFlowTypes: analysis.controlFlowTypes,
			heredocCount: analysis.heredocCount,
			hereStringCount: analysis.hereStringCount,
			maxSubstitutionDepth: analysis.maxCommandSubstitutionDepth,
			commands: analysis.commands,
		};
	}
	if (dialect === "cmd") {
		const analysis = analyzeCmdCommand(command);
		if (!analysis.parsed || analysis.hasSyntaxError) return null;
		return {
			commandCount: analysis.commandCount,
			controlFlowTypes: analysis.controlFlowTypes,
			heredocCount: 0,
			hereStringCount: 0,
			maxSubstitutionDepth: 0,
			commands: analysis.commands,
		};
	}
	const analysis = analyzePowerShellCommand(command);
	if (!analysis.parsed || analysis.hasSyntaxError) return null;
	return {
		commandCount: analysis.commandCount,
		controlFlowTypes: analysis.controlFlowTypes,
		heredocCount: 0,
		hereStringCount: analysis.hereStringCount,
		maxSubstitutionDepth: analysis.maxSubExpressionDepth,
		commands: analysis.commands,
	};
}

function collectReasons(facts: ComplexityFacts, rules: DialectRules): string[] {
	const reasons: string[] = [];
	for (const [type, phrase] of rules.controlFlow) {
		if (facts.controlFlowTypes.includes(type) && !reasons.includes(phrase)) reasons.push(phrase);
	}
	if (facts.heredocCount > 0) reasons.push("a heredoc");
	if (facts.hereStringCount > 0) reasons.push("a here-string");
	if (facts.maxSubstitutionDepth > 1) reasons.push("a nested command substitution");
	return reasons;
}

/** Executable name without directory or `.exe`, as written. */
function baseName(name: string): string {
	return name.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "");
}

const POSIX_SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

interface WrappedScript {
	dialect: ShellComplexityDialect;
	script: string;
	label: string;
}

/** The script a command hands to another shell as one string, if any. */
function wrappedScript(cmd: ShellCommandFacts): WrappedScript | null {
	const base = baseName(cmd.name);
	const lower = base.toLowerCase();
	const args = cmd.args;
	if (POSIX_SHELLS.has(lower)) {
		const i = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
		const script = i >= 0 ? args[i + 1] : undefined;
		return script === undefined ? null : { dialect: "bash", script, label: `${base} ${args[i]}` };
	}
	if (lower === "pwsh" || lower === "powershell") {
		const i = args.findIndex((a) => /^-(c|command)$/i.test(a));
		if (i < 0 || i + 1 >= args.length) return null;
		return {
			dialect: "powershell",
			script: args.slice(i + 1).join(" "),
			label: `${base} ${args[i]}`,
		};
	}
	if (lower === "invoke-expression" || lower === "iex") {
		const i = args.findIndex((a) => /^-command$/i.test(a));
		const script = i >= 0 ? args[i + 1] : args.find((a) => !a.startsWith("-"));
		return script === undefined ? null : { dialect: "powershell", script, label: base };
	}
	if (lower === "cmd") {
		const raw = cmd.rawArgs ?? args;
		const i = raw.findIndex((a) => /^\/[ck]$/i.test(a));
		if (i < 0 || i + 1 >= raw.length) return null;
		let script = raw.slice(i + 1).join(" ");
		// `/s` semantics: one outer quote pair around the whole line is removed.
		if (script.length >= 2 && script.startsWith('"') && script.endsWith('"')) {
			script = script.slice(1, -1);
		}
		return { dialect: "cmd", script, label: `${base} ${raw[i]}` };
	}
	return null;
}

function interpreterFlag(lower: string): RegExp | null {
	if (/^python[\d.]*$/.test(lower) || lower === "py") return /^-c$/;
	if (lower === "node" || lower === "bun" || lower === "deno") return /^(-e|--eval|-p|--print)$/;
	if (lower === "perl") return /^-[A-Za-z]*[eE]$/;
	if (lower === "ruby") return /^-[A-Za-z]*e$/;
	return null;
}

/** The inline program a `python3 -c` / `node -e` / … command carries, if any. */
function inlineProgram(cmd: ShellCommandFacts): { label: string; length: number } | null {
	const base = baseName(cmd.name);
	const flag = interpreterFlag(base.toLowerCase());
	if (!flag) return null;
	const i = cmd.args.findIndex((a) => flag.test(a));
	const body = i >= 0 ? cmd.args[i + 1] : undefined;
	return body === undefined ? null : { label: `${base} ${cmd.args[i]}`, length: body.length };
}

const FILE_WRITE_COMMANDS: ReadonlySet<string> = new Set([
	"set-content",
	"add-content",
	"out-file",
	"sc",
	"ac",
]);
const FILE_READ_COMMANDS: ReadonlySet<string> = new Set([
	"cat",
	"head",
	"tail",
	"less",
	"more",
	"bat",
	"type",
	"get-content",
	"gc",
]);
const SEARCH_COMMANDS: ReadonlySet<string> = new Set([
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"ag",
	"ack",
	"select-string",
	"sls",
	"findstr",
]);
const LISTING_COMMANDS: ReadonlySet<string> = new Set([
	"find",
	"fd",
	"ls",
	"tree",
	"du",
	"dir",
	"get-childitem",
	"gci",
]);

function addCommandConstructs(cmd: ShellCommandFacts, out: Set<ShellComplexityConstruct>): void {
	const lower = baseName(cmd.name).toLowerCase();
	const positional = cmd.args.filter((a) => a !== "" && !a.startsWith("-"));
	if (
		cmd.writesFile ||
		FILE_WRITE_COMMANDS.has(lower) ||
		(lower === "tee" && positional.length > 0)
	) {
		out.add("file-write");
	}
	const inPlace = cmd.args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith("--in-place"));
	if ((lower === "sed" || lower === "perl") && inPlace) out.add("file-edit");
	if (cmd.heredoc && interpreterFlag(lower)) out.add("interpreter-program");
	if (FILE_READ_COMMANDS.has(lower) && positional.length > 0) out.add("file-read");
	if (SEARCH_COMMANDS.has(lower)) out.add("search");
	if (LISTING_COMMANDS.has(lower)) out.add("listing");
}

interface Evaluation {
	commandCount: number;
	reasons: string[];
	constructs: Set<ShellComplexityConstruct>;
}

function evaluate(
	command: string,
	dialect: ShellComplexityDialect,
	depth: number,
): Evaluation | null {
	const facts = analyzeFacts(command, dialect);
	if (!facts) return null;
	let commandCount = facts.commandCount;
	const reasons = collectReasons(facts, DIALECT_RULES[dialect]);
	const constructs = new Set<ShellComplexityConstruct>();
	for (const cmd of facts.commands) {
		const program = inlineProgram(cmd);
		if (program && program.length > MAX_INLINE_INTERPRETER_BODY_LENGTH) {
			reasons.push(
				`a ${program.length}-character inline ${program.label} program (limit ${MAX_INLINE_INTERPRETER_BODY_LENGTH})`,
			);
			constructs.add("interpreter-program");
		}
		const wrapped = depth < MAX_WRAPPED_SHELL_DEPTH ? wrappedScript(cmd) : null;
		if (!wrapped) continue;
		// An unparseable wrapped script fails open like a top-level one.
		const inner = evaluate(wrapped.script, wrapped.dialect, depth + 1);
		if (!inner) continue;
		commandCount += inner.commandCount;
		for (const reason of inner.reasons) reasons.push(`${reason} inside ${wrapped.label}`);
		for (const construct of inner.constructs) constructs.add(construct);
		constructs.add("wrapped-shell");
	}
	for (const cmd of facts.commands) addCommandConstructs(cmd, constructs);
	if (facts.controlFlowTypes.some((type) => LOOP_TYPES.has(type))) constructs.add("loop");
	return { commandCount, reasons, constructs };
}

/**
 * Decide whether a shell command is simple enough to run. Fails open on any
 * parse failure, syntax error, or exception thrown during analysis.
 */
export function checkShellComplexity(
	command: string,
	dialect: ShellComplexityDialect,
): ShellComplexityVerdict {
	try {
		const result = evaluate(command, dialect, 0);
		if (!result) return { rejected: false, parsed: false };
		if (result.commandCount > MAX_SHELL_SIMPLE_COMMANDS) {
			result.reasons.unshift(
				`${result.commandCount} simple commands (limit ${MAX_SHELL_SIMPLE_COMMANDS})`,
			);
		}
		if (result.reasons.length === 0) return { rejected: false, parsed: true };
		return {
			rejected: true,
			reasons: result.reasons,
			constructs: SHELL_COMPLEXITY_CONSTRUCTS.filter((c) => result.constructs.has(c)),
		};
	} catch {
		return { rejected: false, parsed: false };
	}
}
