/**
 * Shell command complexity check for the boundless shell tool (#170).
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
 */

import type Parser from "tree-sitter";
import { analyzeBashCommand, MAX_BASH_ANALYSIS_INPUT_LENGTH } from "./bash-analysis.js";
import { analyzeCmdCommand } from "./cmd-analysis.js";
import { createTreeSitterParser } from "./tree-sitter-grammars.js";

/** Shell grammars the complexity check understands. */
export type ShellComplexityDialect = "bash" | "powershell" | "cmd";

/** Simple commands allowed in one shell invocation. */
export const MAX_SHELL_SIMPLE_COMMANDS = 3;

export type ShellComplexityVerdict =
	| {
			rejected: false;
			/** False when the check failed open (grammar unavailable or unparseable input). */
			parsed: boolean;
	  }
	| { rejected: true; reasons: string[] };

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
	};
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
			} else if (POWERSHELL_CONTROL_FLOW_TYPES.has(type)) {
				if (!controlFlowTypes.includes(type)) controlFlowTypes.push(type);
			} else if (POWERSHELL_HERE_STRING_TYPES.has(type)) {
				hereStringCount++;
			} else if (type === "sub_expression") {
				depth++;
				maxSubExpressionDepth = Math.max(maxSubExpressionDepth, depth);
			}
			for (const child of node.namedChildren) pending.push([child, depth]);
		}
		return {
			parsed: true,
			hasSyntaxError: root.hasError,
			commandCount,
			controlFlowTypes,
			hereStringCount,
			maxSubExpressionDepth,
		};
	} catch {
		return emptyPowerShellAnalysis();
	}
}

interface ComplexityFacts {
	commandCount: number;
	controlFlowTypes: readonly string[];
	heredocCount: number;
	maxSubstitutionDepth: number;
}

function collectReasons(
	facts: ComplexityFacts,
	controlFlow: ReadonlyArray<readonly [string, string]>,
	heredocPhrase: string,
): string[] {
	const reasons: string[] = [];
	if (facts.commandCount > MAX_SHELL_SIMPLE_COMMANDS) {
		reasons.push(`${facts.commandCount} simple commands (limit ${MAX_SHELL_SIMPLE_COMMANDS})`);
	}
	for (const [type, phrase] of controlFlow) {
		if (facts.controlFlowTypes.includes(type) && !reasons.includes(phrase)) reasons.push(phrase);
	}
	if (facts.heredocCount > 0) reasons.push(heredocPhrase);
	if (facts.maxSubstitutionDepth > 1) reasons.push("a nested command substitution");
	return reasons;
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
		return checkShellComplexityUnguarded(command, dialect);
	} catch {
		return { rejected: false, parsed: false };
	}
}

function checkShellComplexityUnguarded(
	command: string,
	dialect: ShellComplexityDialect,
): ShellComplexityVerdict {
	let reasons: string[];
	if (dialect === "bash") {
		const analysis = analyzeBashCommand(command);
		if (!analysis.parsed || analysis.hasSyntaxError) return { rejected: false, parsed: false };
		reasons = collectReasons(
			{
				commandCount: analysis.commandCount,
				controlFlowTypes: analysis.controlFlowTypes,
				heredocCount: analysis.heredocCount,
				maxSubstitutionDepth: analysis.maxCommandSubstitutionDepth,
			},
			BASH_CONTROL_FLOW,
			"a heredoc",
		);
	} else if (dialect === "cmd") {
		const analysis = analyzeCmdCommand(command);
		if (!analysis.parsed || analysis.hasSyntaxError) return { rejected: false, parsed: false };
		reasons = collectReasons(
			{
				commandCount: analysis.commandCount,
				controlFlowTypes: analysis.controlFlowTypes,
				heredocCount: 0,
				maxSubstitutionDepth: 0,
			},
			CMD_CONTROL_FLOW,
			"a heredoc",
		);
	} else {
		const analysis = analyzePowerShellCommand(command);
		if (!analysis.parsed || analysis.hasSyntaxError) return { rejected: false, parsed: false };
		reasons = collectReasons(
			{
				commandCount: analysis.commandCount,
				controlFlowTypes: analysis.controlFlowTypes,
				heredocCount: analysis.hereStringCount,
				maxSubstitutionDepth: analysis.maxSubExpressionDepth,
			},
			POWERSHELL_CONTROL_FLOW,
			"a here-string",
		);
	}
	return reasons.length > 0 ? { rejected: true, reasons } : { rejected: false, parsed: true };
}
