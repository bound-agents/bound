/**
 * Tree-sitter shell command analysis.
 *
 * Parses a bash command string with the packaged `tree-sitter-bash` grammar and
 * reduces the syntax tree to a flat, typed summary: which commands run, how
 * they are piped and redirected, how much nesting and control flow they carry,
 * and one deterministic complexity score. Analysis never throws — an
 * unavailable grammar, an oversized input, or a parser failure yields
 * `parsed: false` with zero counts.
 */

import type Parser from "tree-sitter";
import { createTreeSitterParser } from "./tree-sitter-grammars.js";

export interface BashCommandAnalysis {
	/** False when the parser could not run; every count is then zero. */
	parsed: boolean;
	/** True when the tree contains ERROR or MISSING nodes (error recovery ran). */
	hasSyntaxError: boolean;
	/** Simple commands: `command`, `declaration_command` (export/local/…), `unset_command`. */
	commandCount: number;
	/** Distinct command names in first-appearance order. */
	commandNames: string[];
	/** Pipelines (`a | b`, `a |& b`). */
	pipelineCount: number;
	/** Stage count of the longest pipeline; 0 when there is no pipeline. */
	maxPipelineDepth: number;
	/** File, heredoc, and herestring redirections. */
	redirectionCount: number;
	/** Command substitutions, process substitutions, and `( … )` subshells. */
	subshellCount: number;
	/** if / for / while / until / case statements and function definitions. */
	controlFlowCount: number;
	/** Weighted sum of the counts above; see {@link BASH_COMPLEXITY_WEIGHTS}. */
	complexityScore: number;
	/** Input length in UTF-16 code units. */
	length: number;
}

/**
 * Weights behind `complexityScore`:
 * `commands*1 + pipelines*2 + redirections*1 + subshells*3 + controlFlow*2`.
 * Nesting (subshells) weighs most because it hides commands from a flat read.
 */
export const BASH_COMPLEXITY_WEIGHTS = {
	command: 1,
	pipeline: 2,
	redirection: 1,
	subshell: 3,
	controlFlow: 2,
} as const;

/** Commands longer than this are not parsed. */
export const MAX_BASH_ANALYSIS_INPUT_LENGTH = 1_000_000;

const COMMAND_TYPES: ReadonlySet<string> = new Set([
	"command",
	"declaration_command",
	"unset_command",
]);
const REDIRECTION_TYPES: ReadonlySet<string> = new Set([
	"file_redirect",
	"heredoc_redirect",
	"herestring_redirect",
]);
const SUBSHELL_TYPES: ReadonlySet<string> = new Set([
	"command_substitution",
	"process_substitution",
	"subshell",
]);
const CONTROL_FLOW_TYPES: ReadonlySet<string> = new Set([
	"if_statement",
	"for_statement",
	"c_style_for_statement",
	"while_statement",
	"case_statement",
	"function_definition",
]);

let parser: Parser | undefined;

function bashParser(): Parser {
	if (!parser) {
		// Throws a clean unavailable error when the bash grammar addon cannot
		// load; analyzeBashCommand catches it and returns an unparsed analysis.
		parser = createTreeSitterParser("bash");
	}
	return parser;
}

function emptyAnalysis(length: number): BashCommandAnalysis {
	return {
		parsed: false,
		hasSyntaxError: false,
		commandCount: 0,
		commandNames: [],
		pipelineCount: 0,
		maxPipelineDepth: 0,
		redirectionCount: 0,
		subshellCount: 0,
		controlFlowCount: 0,
		complexityScore: 0,
		length,
	};
}

function commandName(node: Parser.SyntaxNode): string | undefined {
	if (node.type === "command") {
		const name = node.childForFieldName("name")?.text.trim();
		return name ? name : undefined;
	}
	// `export`, `local`, `declare`, `unset`, … are the first (anonymous) token.
	return node.child(0)?.text;
}

export function analyzeBashCommand(command: string): BashCommandAnalysis {
	const length = command.length;
	if (length > MAX_BASH_ANALYSIS_INPUT_LENGTH) return emptyAnalysis(length);

	let root: Parser.SyntaxNode;
	try {
		root = bashParser().parse(command).rootNode;
	} catch {
		return emptyAnalysis(length);
	}

	const names: string[] = [];
	const seenNames = new Set<string>();
	let commandCount = 0;
	let pipelineCount = 0;
	let maxPipelineDepth = 0;
	let redirectionCount = 0;
	let subshellCount = 0;
	let controlFlowCount = 0;

	const pending: Parser.SyntaxNode[] = [root];
	while (pending.length > 0) {
		const node = pending.pop();
		if (!node) break;
		const type = node.type;
		if (COMMAND_TYPES.has(type)) {
			commandCount++;
			const name = commandName(node);
			if (name && !seenNames.has(name)) {
				seenNames.add(name);
				names.push(name);
			}
		} else if (type === "pipeline") {
			pipelineCount++;
			const stages = node.namedChildren.filter((child) => child.type !== "comment").length;
			maxPipelineDepth = Math.max(maxPipelineDepth, stages);
		} else if (REDIRECTION_TYPES.has(type)) {
			redirectionCount++;
		} else if (SUBSHELL_TYPES.has(type)) {
			subshellCount++;
		} else if (CONTROL_FLOW_TYPES.has(type)) {
			controlFlowCount++;
		}
		// Push in reverse so names come out in source order.
		const children = node.namedChildren;
		for (let index = children.length - 1; index >= 0; index--) {
			const child = children[index];
			if (child) pending.push(child);
		}
	}

	const weights = BASH_COMPLEXITY_WEIGHTS;
	return {
		parsed: true,
		hasSyntaxError: root.hasError,
		commandCount,
		commandNames: names,
		pipelineCount,
		maxPipelineDepth,
		redirectionCount,
		subshellCount,
		controlFlowCount,
		complexityScore:
			commandCount * weights.command +
			pipelineCount * weights.pipeline +
			redirectionCount * weights.redirection +
			subshellCount * weights.subshell +
			controlFlowCount * weights.controlFlow,
		length,
	};
}
