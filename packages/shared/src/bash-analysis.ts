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
	/** Distinct control-flow node types (see `controlFlowCount`) in first-appearance order. */
	controlFlowTypes: string[];
	/** Heredoc redirections (`<<EOF`, `<<-EOF`); herestrings are not heredocs. */
	heredocCount: number;
	/**
	 * Deepest nesting of command substitutions (`$( … )` / backticks): 0 with
	 * none, 1 for `$(a)`, 2 for `$(a $(b))`.
	 */
	maxCommandSubstitutionDepth: number;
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
		controlFlowTypes: [],
		heredocCount: 0,
		maxCommandSubstitutionDepth: 0,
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

/** The grammar can wrap a prefix pipeline in a redirect, e.g. `a | b >x | c`. */
function unwrappedPipeline(node: Parser.SyntaxNode): Parser.SyntaxNode | undefined {
	let body: Parser.SyntaxNode | null = node;
	while (body?.type === "redirected_statement") body = body.childForFieldName("body");
	return body?.type === "pipeline" ? body : undefined;
}

// tree-sitter-bash can absorb a newline as argument/destination whitespace
// in a pipeline before a later file redirect. Recover only newlines between
// syntax nodes, never ones inside a quoted word or escaped line continuation.
function swallowedCommandSeparators(root: Parser.SyntaxNode, source: string): Set<number> {
	const separators = new Set<number>();
	const pending = [root];
	while (pending.length > 0) {
		const node = pending.pop();
		if (!node) break;
		const children = node.namedChildren;
		if (node.type === "command" || node.type === "file_redirect") {
			let previous: Parser.SyntaxNode | undefined;
			for (const child of children) {
				if (previous && previous.type !== "comment") {
					const gap = source.slice(previous.endIndex, child.startIndex);
					// Actual gaps are whitespace and line continuations, not shell tokens.
					const separator = /(^|[^\\])\n/.exec(gap);
					if (separator) {
						separators.add(previous.endIndex + separator.index + separator[0].length - 1);
					}
				}
				previous = child;
			}
		}
		for (const child of children) pending.push(child);
	}
	return separators;
}

export function analyzeBashCommand(command: string): BashCommandAnalysis {
	const length = command.length;
	if (length > MAX_BASH_ANALYSIS_INPUT_LENGTH) return emptyAnalysis(length);

	let root: Parser.SyntaxNode;
	try {
		const parser = bashParser();
		let source = command;
		root = parser.parse(source).rootNode;
		// A correction can expose another swallowed separator. Bound the repair
		// work; stop if the grammar would lose a valid parse.
		for (let attempt = 0; attempt < 4 && !root.hasError; attempt++) {
			const separators = swallowedCommandSeparators(root, source);
			if (separators.size === 0) break;
			const corrected = source.replace(/\n/g, (newline, offset: number) =>
				separators.has(offset) ? `;${newline}` : newline,
			);
			const candidate = parser.parse(corrected).rootNode;
			if (candidate.hasError) break;
			root = candidate;
			source = corrected;
		}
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
	const controlFlowTypes: string[] = [];
	let heredocCount = 0;
	let maxCommandSubstitutionDepth = 0;

	// Each entry carries the command-substitution depth of its enclosing scope.
	const pending: Array<[Parser.SyntaxNode, number]> = [[root, 0]];
	const countedPipelinePrefixes = new Set<number>();
	// The walk reads native tree-sitter nodes; an exception there fails open
	// like a parse failure rather than reaching the caller.
	try {
		while (pending.length > 0) {
			const entry = pending.pop();
			if (!entry) break;
			const [node, enclosingDepth] = entry;
			let depth = enclosingDepth;
			const type = node.type;
			if (COMMAND_TYPES.has(type)) {
				commandCount++;
				const name = commandName(node);
				if (name && !seenNames.has(name)) {
					seenNames.add(name);
					names.push(name);
				}
			} else if (type === "pipeline") {
				if (!countedPipelinePrefixes.has(node.id)) {
					pipelineCount++;
					let stages = 0;
					const members = [node];
					for (let i = 0; i < members.length; i++) {
						for (const child of members[i].namedChildren) {
							if (child.type === "comment") continue;
							const prefix = unwrappedPipeline(child);
							if (prefix) {
								countedPipelinePrefixes.add(prefix.id);
								members.push(prefix);
							} else {
								stages++;
							}
						}
					}
					maxPipelineDepth = Math.max(maxPipelineDepth, stages);
				}
			} else if (REDIRECTION_TYPES.has(type)) {
				redirectionCount++;
				if (type === "heredoc_redirect") heredocCount++;
			} else if (SUBSHELL_TYPES.has(type)) {
				subshellCount++;
				if (type === "command_substitution") {
					depth++;
					maxCommandSubstitutionDepth = Math.max(maxCommandSubstitutionDepth, depth);
				}
			} else if (CONTROL_FLOW_TYPES.has(type)) {
				controlFlowCount++;
				if (!controlFlowTypes.includes(type)) controlFlowTypes.push(type);
			}
			// Push in reverse so names come out in source order.
			const children = node.namedChildren;
			for (let index = children.length - 1; index >= 0; index--) {
				const child = children[index];
				if (child) pending.push([child, depth]);
			}
		}
	} catch {
		return emptyAnalysis(length);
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
		controlFlowTypes,
		heredocCount,
		maxCommandSubstitutionDepth,
		complexityScore:
			commandCount * weights.command +
			pipelineCount * weights.pipeline +
			redirectionCount * weights.redirection +
			subshellCount * weights.subshell +
			controlFlowCount * weights.controlFlow,
		length,
	};
}
