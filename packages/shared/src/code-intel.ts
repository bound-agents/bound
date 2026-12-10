/**
 * Shared tree-sitter code-intelligence core.
 *
 * Backs `boundless_find_symbol` / `bms_find_symbol` (definition vs reference
 * lookup) and `boundless_ast_query` / `bms_ast_query` (node-type, preset, or
 * S-expression queries). Like `./search.ts`, each surface owns only file
 * enumeration and feeds `{ path, content }` pairs here, so the classifier, the
 * caps, and the `path:line:hash:kind:preview` output contract cannot diverge
 * between host and sandbox.
 *
 * Only parser-backed languages participate (see `treeSitterLanguageNameForPath`);
 * files in other languages are skipped and not counted as searched. Parse
 * errors are tolerated: tree-sitter's error recovery still yields usable nodes.
 */

import type Parser from "tree-sitter";
import { computeLineHash } from "./hashline.js";
import {
	isTreeSitterLanguageName,
	MAX_SOURCE_STRUCTURE_INPUT_BYTES,
	TREE_SITTER_LANGUAGE_NAMES,
	type TreeSitterLanguageName,
	treeSitterGrammarIdForLanguage,
	treeSitterLanguage,
	treeSitterLanguageNameForPath,
} from "./read-structure.js";
import {
	buildPreview,
	DEFAULT_MAX_MATCHES,
	DEFAULT_MAX_PREVIEW_CHARS,
	type SearchFileInput,
} from "./search.js";
import {
	createTreeSitterParser,
	isTreeSitterGrammarAvailable,
	treeSitterParserClass,
} from "./tree-sitter-grammars.js";

export type SymbolKind = "definition" | "reference";
export type SymbolKindFilter = SymbolKind | "all";

export interface CodeIntelMatch {
	path: string;
	/** 1-based line of the node's first character. */
	line: number;
	/** 1-based column of the node's first character. */
	column: number;
	/** Hashline hash of the full line, so `${line}:${hash}` feeds edit tools directly. */
	hash: string;
	/** `definition` / `reference` for symbol lookup; capture name or node type for queries. */
	kind: string;
	/** Bounded preview of the line. */
	preview: string;
}

export interface CodeIntelResult {
	matches: CodeIntelMatch[];
	/** True when the result cap stopped the scan early. */
	truncated: boolean;
	/** Parser-backed files examined. */
	filesSearched: number;
	filesMatched: number;
	/** Languages skipped because the S-expression query did not compile for them. */
	skippedLanguages: TreeSitterLanguageName[];
}

export interface FindSymbolOptions {
	symbol: string;
	kind?: SymbolKindFilter;
	caseInsensitive?: boolean;
	/** Match identifiers that start with `symbol` rather than equal it. */
	prefix?: boolean;
	maxResults?: number;
}

export interface AstQueryOptions {
	/** Preset name, node type(s), or a tree-sitter S-expression query. */
	query: string;
	/** Restrict to files of one parser-backed language. */
	language?: string;
	maxResults?: number;
}

/**
 * Named presets: node types per concept, unioned across grammars. A type that
 * a grammar lacks simply never matches there.
 */
export const AST_QUERY_PRESETS: Readonly<Record<string, readonly string[]>> = {
	imports: [
		"import_statement",
		"import_from_statement",
		"import_declaration",
		"import_header",
		"use_declaration",
		"preproc_include",
	],
	exports: ["export_statement"],
	functions: [
		"function_declaration",
		"generator_function_declaration",
		"function_signature",
		"method_definition",
		"method_declaration",
		"function_definition",
		"function_item",
		"method",
		"singleton_method",
		"constructor_declaration",
	],
	classes: [
		"class_declaration",
		"abstract_class_declaration",
		"class_definition",
		"class_specifier",
		"struct_specifier",
		"struct_item",
		"enum_item",
		"trait_item",
		"interface_declaration",
		"enum_declaration",
		"record_declaration",
		"object_declaration",
		"protocol_declaration",
		"class",
		"module",
	],
	calls: ["call_expression", "call", "method_invocation", "command", "macro_invocation"],
};

// ─── Parsing ────────────────────────────────────────────────────────

const parsers = new Map<TreeSitterLanguageName, Parser>();

/**
 * Parse `content`, or return undefined when it cannot be parsed. A language
 * whose native grammar is unavailable on this host is skipped the same way, so
 * one missing addon never fails a whole multi-language scan.
 */
function parse(language: TreeSitterLanguageName, content: string): Parser.SyntaxNode | undefined {
	let parser = parsers.get(language);
	if (!parser) {
		if (!isTreeSitterGrammarAvailable(treeSitterGrammarIdForLanguage(language))) return undefined;
		parser = createTreeSitterParser(treeSitterGrammarIdForLanguage(language));
		parsers.set(language, parser);
	}
	try {
		return parser.parse(content).rootNode;
	} catch {
		return undefined;
	}
}

interface ParsedFile {
	path: string;
	language: TreeSitterLanguageName;
	root: Parser.SyntaxNode;
	lines: string[];
}

function* parsedFiles(
	files: Iterable<SearchFileInput>,
	accept: (file: SearchFileInput, language: TreeSitterLanguageName) => boolean,
): Generator<ParsedFile> {
	for (const file of files) {
		const language = treeSitterLanguageNameForPath(file.path);
		if (!language) continue;
		if (Buffer.byteLength(file.content, "utf8") > MAX_SOURCE_STRUCTURE_INPUT_BYTES) continue;
		if (!accept(file, language)) continue;
		const root = parse(language, file.content);
		if (!root) continue;
		yield { path: file.path, language, root, lines: file.content.split("\n") };
	}
}

/**
 * Resolve the caller's `maxResults`. There is no upper ceiling: the universal
 * tool-result byte cap bounds output size, so an explicit request for more hits
 * is honoured rather than silently clamped.
 */
function resolveMaxResults(maxResults: number | undefined): number {
	if (maxResults === undefined) return DEFAULT_MAX_MATCHES;
	if (!Number.isFinite(maxResults) || maxResults < 1) {
		throw new Error("maxResults must be a finite number >= 1");
	}
	return Math.floor(maxResults);
}

function matchAt(file: ParsedFile, node: Parser.SyntaxNode, kind: string): CodeIntelMatch {
	const { row, column } = node.startPosition;
	const line = file.lines[row] ?? "";
	const end = row === node.endPosition.row ? node.endPosition.column : line.length;
	return {
		path: file.path,
		line: row + 1,
		column: column + 1,
		hash: computeLineHash(line),
		kind,
		preview: buildPreview(line, column, end, DEFAULT_MAX_PREVIEW_CHARS),
	};
}

class ResultCollector {
	readonly matches: CodeIntelMatch[] = [];
	truncated = false;
	filesSearched = 0;
	filesMatched = 0;

	constructor(private readonly max: number) {}

	/** Record one file's matches; returns false once the cap is reached. */
	addFile(matches: CodeIntelMatch[]): boolean {
		this.filesSearched++;
		if (matches.length === 0) return true;
		this.filesMatched++;
		for (const match of matches) {
			if (this.matches.length >= this.max) {
				this.truncated = true;
				return false;
			}
			this.matches.push(match);
		}
		return true;
	}

	result(skippedLanguages: TreeSitterLanguageName[] = []): CodeIntelResult {
		return {
			matches: this.matches,
			truncated: this.truncated,
			filesSearched: this.filesSearched,
			filesMatched: this.filesMatched,
			skippedLanguages,
		};
	}
}

function walk(root: Parser.SyntaxNode, visit: (node: Parser.SyntaxNode) => void): void {
	const pending = [root];
	while (pending.length > 0) {
		const node = pending.pop();
		if (!node) break;
		visit(node);
		const children = node.namedChildren;
		for (let index = children.length - 1; index >= 0; index--) {
			const child = children[index];
			if (child) pending.push(child);
		}
	}
}

// ─── Symbol classification ──────────────────────────────────────────

const IDENTIFIER_TYPES: ReadonlySet<string> = new Set([
	"identifier",
	"type_identifier",
	"property_identifier",
	"private_property_identifier",
	"field_identifier",
	"shorthand_property_identifier",
	"shorthand_property_identifier_pattern",
	"statement_identifier",
	"simple_identifier",
	"namespace_identifier",
	"package_identifier",
	"constant",
	"variable_name",
]);

/** Parents whose `name` field names something defined elsewhere. */
const REFERENCE_NAME_PARENTS: ReadonlySet<string> = new Set([
	"method_invocation",
	"scoped_identifier",
	"scoped_type_identifier",
	"import_specifier",
	"export_specifier",
	"aliased_import",
	"struct_expression",
	"generic_type",
	"jsx_opening_element",
	"jsx_closing_element",
	"jsx_self_closing_element",
	"annotation",
	"marker_annotation",
	"keyword_argument",
	"named_argument",
	"import_from_statement",
	"import_statement",
]);

/** Parents whose direct identifier children are parameter definitions. */
const PARAMETER_LIST_PARENTS: ReadonlySet<string> = new Set([
	"parameters",
	"lambda_parameters",
	"method_parameters",
	"block_parameters",
	"typed_parameter",
	"list_splat_pattern",
	"dictionary_splat_pattern",
]);

/** Kotlin declarations name themselves with an unlabeled first identifier child. */
const KOTLIN_NAMED_PARENTS: ReadonlySet<string> = new Set([
	"class_declaration",
	"object_declaration",
	"function_declaration",
	"type_alias",
	"variable_declaration",
	"class_parameter",
	"parameter",
]);

function fieldOf(node: Parser.SyntaxNode): string | undefined {
	const parent = node.parent;
	if (!parent) return undefined;
	for (let index = 0; index < parent.childCount; index++) {
		if (parent.child(index)?.id === node.id) return parent.fieldNameForChild(index) ?? undefined;
	}
	return undefined;
}

function isDefinition(node: Parser.SyntaxNode, language: TreeSitterLanguageName): boolean {
	const parent = node.parent;
	if (!parent) return false;
	const field = fieldOf(node);

	if (language === "bash") {
		return (
			field === "name" &&
			(parent.type === "function_definition" || parent.type === "variable_assignment")
		);
	}
	if (language === "kotlin" && KOTLIN_NAMED_PARENTS.has(parent.type)) {
		const first = parent.namedChildren.find(
			(child) => child.type === "simple_identifier" || child.type === "type_identifier",
		);
		return first?.id === node.id;
	}
	if (field === "name") {
		// `Foo::bar` in a declarator position defines `bar`.
		if (parent.type === "qualified_identifier") return fieldOf(parent) === "declarator";
		return !REFERENCE_NAME_PARENTS.has(parent.type);
	}
	if (field === "declarator") return true;
	if (field === "parameter") return true;
	if (field === "pattern") {
		return parent.type.endsWith("parameter") || parent.type === "let_declaration";
	}
	if (field === "left" && (parent.type === "assignment" || parent.type === "for_statement")) {
		// Python/Ruby bind names by assignment; TS assignment_expression is a reassignment.
		return language === "python" || language === "ruby";
	}
	if (parent.type === "expression_list" && fieldOf(parent) === "left") {
		return (
			parent.parent?.type === "short_var_declaration" || parent.parent?.type === "range_clause"
		);
	}
	if (field === "alias") return true;
	return field === undefined && PARAMETER_LIST_PARENTS.has(parent.type);
}

function isSymbolNode(node: Parser.SyntaxNode, language: TreeSitterLanguageName): boolean {
	if (IDENTIFIER_TYPES.has(node.type)) return true;
	if (language !== "bash" || node.type !== "word") return false;
	const parent = node.parent?.type;
	return parent === "command_name" || parent === "function_definition";
}

function symbolMatcher(options: FindSymbolOptions): (text: string) => boolean {
	const fold = (value: string) => (options.caseInsensitive ? value.toLowerCase() : value);
	const wanted = fold(options.symbol);
	return options.prefix ? (text) => fold(text).startsWith(wanted) : (text) => fold(text) === wanted;
}

/**
 * Find identifiers matching `symbol` and classify each as a definition (a
 * declaration's name, parameter, or binding) or a reference (every other use).
 * Comments and strings never match because they are not identifier nodes.
 */
export function findSymbols(
	files: Iterable<SearchFileInput>,
	options: FindSymbolOptions,
): CodeIntelResult {
	if (options.symbol.length === 0) throw new Error("symbol must be a non-empty string");
	const kindFilter = options.kind ?? "all";
	const matches = symbolMatcher(options);
	const needle = options.caseInsensitive ? options.symbol.toLowerCase() : options.symbol;
	const collector = new ResultCollector(resolveMaxResults(options.maxResults));

	const candidates = parsedFiles(files, (file) =>
		// Cheap substring prefilter before parsing.
		(options.caseInsensitive ? file.content.toLowerCase() : file.content).includes(needle),
	);
	for (const file of candidates) {
		const fileMatches: CodeIntelMatch[] = [];
		walk(file.root, (node) => {
			if (!isSymbolNode(node, file.language) || !matches(node.text)) return;
			const kind: SymbolKind = isDefinition(node, file.language) ? "definition" : "reference";
			if (kindFilter === "all" || kindFilter === kind) fileMatches.push(matchAt(file, node, kind));
		});
		if (!collector.addFile(fileMatches)) break;
	}
	return collector.result();
}

// ─── Structural queries ─────────────────────────────────────────────

type CompiledQuery =
	{ mode: "types"; types: ReadonlySet<string> } | { mode: "sexp"; source: string };

const NODE_TYPE_LIST = /^[A-Za-z_]\w*(?:(?:\s+(?:,\s*)?|,\s*)[A-Za-z_]\w*)*$/;

function classifyQuery(query: string): CompiledQuery {
	const trimmed = query.trim();
	if (trimmed.length === 0) throw new Error("query must be a non-empty string");
	const preset = Object.hasOwn(AST_QUERY_PRESETS, trimmed) ? AST_QUERY_PRESETS[trimmed] : undefined;
	if (preset) return { mode: "types", types: new Set(preset) };
	if (NODE_TYPE_LIST.test(trimmed)) {
		return { mode: "types", types: new Set(trimmed.split(/[\s,]+/).filter(Boolean)) };
	}
	if (!/@[\w.-]+/.test(trimmed)) {
		throw new Error(
			"Invalid query: an S-expression query must capture at least one node with @name",
		);
	}
	return { mode: "sexp", source: trimmed };
}

function nodeTypeExists(language: TreeSitterLanguageName, type: string): boolean {
	try {
		new (treeSitterParserClass().Query)(treeSitterLanguage(language), `(${type})`);
		return true;
	} catch {
		return false;
	}
}

/**
 * Run a structural query. `query` is a preset name (see
 * {@link AST_QUERY_PRESETS}), one or more node types (space/comma separated),
 * or a tree-sitter S-expression with `@captures`. Throws a clean Error for an
 * unknown language, an S-expression that compiles for no scanned language, or
 * node types that exist in no scanned language's grammar.
 */
export function queryStructure(
	files: Iterable<SearchFileInput>,
	options: AstQueryOptions,
): CodeIntelResult {
	const language = options.language?.trim().toLowerCase() || undefined;
	if (language !== undefined && !isTreeSitterLanguageName(language)) {
		throw new Error(
			`Unknown language "${options.language}"; expected one of: ${TREE_SITTER_LANGUAGE_NAMES.join(", ")}`,
		);
	}
	const compiled = classifyQuery(options.query);
	const collector = new ResultCollector(resolveMaxResults(options.maxResults));

	const queries = new Map<TreeSitterLanguageName, Parser.Query | Error>();
	const typeValidity = new Map<TreeSitterLanguageName, boolean>();
	const compileFor = (name: TreeSitterLanguageName): Parser.Query | Error => {
		let entry = queries.get(name);
		if (!entry && compiled.mode === "sexp") {
			try {
				entry = new (treeSitterParserClass().Query)(treeSitterLanguage(name), compiled.source);
			} catch (err) {
				entry = err instanceof Error ? err : new Error(String(err));
			}
			queries.set(name, entry);
		}
		return entry ?? new Error("not an S-expression query");
	};

	for (const file of parsedFiles(files, (_file, fileLanguage) =>
		language === undefined ? true : fileLanguage === language,
	)) {
		const fileMatches: CodeIntelMatch[] = [];
		if (compiled.mode === "types") {
			if (!typeValidity.has(file.language)) {
				typeValidity.set(
					file.language,
					[...compiled.types].some((type) => nodeTypeExists(file.language, type)),
				);
			}
			walk(file.root, (node) => {
				// The root (Python's `module`, …) is the file itself, never a match.
				if (node.parent && compiled.types.has(node.type)) {
					fileMatches.push(matchAt(file, node, node.type));
				}
			});
		} else {
			const query = compileFor(file.language);
			if (query instanceof Error) {
				collector.filesSearched++;
				continue;
			}
			for (const capture of query.captures(file.root)) {
				fileMatches.push(matchAt(file, capture.node, capture.name));
			}
			fileMatches.sort((a, b) => a.line - b.line || a.column - b.column);
		}
		if (!collector.addFile(fileMatches)) break;
	}

	if (compiled.mode === "sexp") {
		const failed = [...queries].filter(([, entry]) => entry instanceof Error);
		if (failed.length > 0 && failed.length === queries.size) {
			const [, first] = failed[0] as [TreeSitterLanguageName, Error];
			throw new Error(
				`Invalid query: ${first.message} (languages: ${failed.map(([name]) => name).join(", ")})`,
			);
		}
		return collector.result(failed.map(([name]) => name));
	}
	if (typeValidity.size > 0 && ![...typeValidity.values()].some(Boolean)) {
		throw new Error(
			`Invalid query: no node type "${[...compiled.types].join(", ")}" in languages: ${[...typeValidity.keys()].join(", ")}`,
		);
	}
	return collector.result();
}

// ─── Formatting ─────────────────────────────────────────────────────

function plural(n: number, word: string): string {
	if (n === 1) return `${n} ${word}`;
	const suffix = /(?:ch|sh|s|x|z)$/.test(word) ? "es" : "s";
	return `${n} ${word}${suffix}`;
}

/**
 * Render `path:line:hash:kind:preview` lines plus a summary footer. As with
 * search results, `${line}:${hash}` is a ready-made edit anchor.
 */
export function formatCodeIntelResults(result: CodeIntelResult): string {
	const searched = `${plural(result.filesSearched, "file")} searched`;
	const notes: string[] = [];
	if (result.skippedLanguages.length > 0) {
		notes.push(`query did not compile for: ${result.skippedLanguages.join(", ")}`);
	}
	if (result.truncated) {
		notes.push("results truncated — more matches exist, narrow your query or scope");
	}
	const suffix = notes.length > 0 ? `; ${notes.join("; ")}` : "";
	if (result.matches.length === 0) return `No matches found (${searched})${suffix}.`;

	const lines = result.matches.map((m) => `${m.path}:${m.line}:${m.hash}:${m.kind}:${m.preview}`);
	const definitions = result.matches.filter((m) => m.kind === "definition").length;
	const references = result.matches.filter((m) => m.kind === "reference").length;
	const breakdown =
		definitions + references === result.matches.length
			? ` (${plural(definitions, "definition")}, ${plural(references, "reference")})`
			: "";
	const summary = `${plural(result.matches.length, "match")}${breakdown} in ${plural(
		result.filesMatched,
		"file",
	)} (${searched})${suffix}`;
	return `${lines.join("\n")}\n\n${summary}`;
}
