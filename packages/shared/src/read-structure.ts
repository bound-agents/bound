import type Parser from "tree-sitter";
import { computeLineHash } from "./hashline";
import {
	createTreeSitterParser,
	isTreeSitterUnavailableError,
	loadTreeSitterGrammar,
	type TreeSitterGrammarId,
	type TreeSitterLanguage,
} from "./tree-sitter-grammars";

export interface StructureSymbol {
	name: string;
	anchor: string;
}

interface ExtractedSymbol {
	name: string;
	offset: number;
}

type StructureExtractor = (source: string, path: string) => ExtractedSymbol[];

export const MAX_STRUCTURE_OUTPUT_BYTES = 50_000;
/** Bound parser work before a source file can consume unbounded CPU or memory. */
export const MAX_SOURCE_STRUCTURE_INPUT_BYTES = 1_000_000;
export const SOURCE_STRUCTURE_INPUT_LIMIT_ERROR = "source file exceeds read_structure input limit";
export const SOURCE_STRUCTURE_PARSE_ERROR = "could not parse source structure";

const PYTHON_EXTENSIONS = [".py", ".pyi"] as const;
const GO_EXTENSIONS = [".go"] as const;
const RUST_EXTENSIONS = [".rs"] as const;
const RUBY_EXTENSIONS = [".rb", ".rake", ".gemspec"] as const;
const PHP_EXTENSIONS = [".php", ".php3", ".php4", ".php5", ".phtml"] as const;
const JAVA_EXTENSIONS = [".java"] as const;
const KOTLIN_EXTENSIONS = [".kt", ".kts"] as const;
const C_EXTENSIONS = [".c", ".h"] as const;
const CPP_EXTENSIONS = [".cc", ".cp", ".cpp", ".cxx", ".c++", ".hh", ".hpp", ".hxx"] as const;
const CSHARP_EXTENSIONS = [".cs", ".csx"] as const;
const SWIFT_EXTENSIONS = [".swift"] as const;
const LUA_EXTENSIONS = [".lua"] as const;
const SHELL_EXTENSIONS = [".sh", ".bash", ".zsh", ".ksh"] as const;
const SQL_EXTENSIONS = [".sql"] as const;

const TYPESCRIPT_EXTENSIONS = [
	".d.mts",
	".d.cts",
	".d.ts",
	".tsx",
	".jsx",
	".mjs",
	".cjs",
	".ts",
	".js",
] as const;

function extensionForPath(path: string): string | undefined {
	const lowerPath = path.toLowerCase();
	return [
		...TYPESCRIPT_EXTENSIONS,
		...PYTHON_EXTENSIONS,
		...GO_EXTENSIONS,
		...RUST_EXTENSIONS,
		...RUBY_EXTENSIONS,
		...PHP_EXTENSIONS,
		...JAVA_EXTENSIONS,
		...KOTLIN_EXTENSIONS,
		...C_EXTENSIONS,
		...CPP_EXTENSIONS,
		...CSHARP_EXTENSIONS,
		...SWIFT_EXTENSIONS,
		...LUA_EXTENSIONS,
		...SHELL_EXTENSIONS,
		...SQL_EXTENSIONS,
	].find((extension) => lowerPath.endsWith(extension));
}

/** Top-level Tree-sitter TypeScript node types whose `name` field is the outline symbol. */
const TYPESCRIPT_NAMED_DECLARATIONS = new Set([
	"function_declaration",
	"generator_function_declaration",
	"function_signature",
	"class_declaration",
	"abstract_class_declaration",
	"interface_declaration",
	"type_alias_declaration",
	"enum_declaration",
	"internal_module",
	"module",
]);

/**
 * Unquote a string-literal module export name (`export { a as "b-c" }`) to its
 * contents, matching TypeScript's `element.name.text`. Literals with escape
 * sequences keep their source text rather than guessing at the cooked value.
 */
function exportSpecifierName(node: Parser.SyntaxNode): string {
	if (node.type !== "string") return node.text;
	const parts = node.namedChildren;
	return parts.every((part) => part.type === "string_fragment")
		? parts.map((part) => part.text).join("")
		: node.text;
}

function typeScriptDeclarationNames(node: Parser.SyntaxNode): string[] {
	if (node.type === "export_statement") {
		// `export default <expression>` (including anonymous function/class
		// expressions) lands in the `value` field and names nothing.
		const declaration = node.childForFieldName("declaration");
		if (declaration) return typeScriptDeclarationNames(declaration);
		const clause = node.namedChildren.find((child) => child.type === "export_clause");
		return (clause?.namedChildren ?? []).flatMap((specifier) => {
			if (specifier.type !== "export_specifier") return [];
			const name = specifier.childForFieldName("alias") ?? specifier.childForFieldName("name");
			return name ? [exportSpecifierName(name)] : [];
		});
	}
	if (node.type === "expression_statement") {
		// The grammar treats a bare `namespace X {}` after another statement as an
		// expression statement wrapping `internal_module`.
		const inner = node.namedChild(0);
		return inner && (inner.type === "internal_module" || inner.type === "module")
			? typeScriptDeclarationNames(inner)
			: [];
	}
	if (node.type === "ambient_declaration") {
		// `declare global { ... }` has no name node; TypeScript names it `global`.
		if (node.children.some((child) => child.type === "global")) return ["global"];
		const declaration = node.namedChildren.find((child) => child.type !== "comment");
		return declaration ? typeScriptDeclarationNames(declaration) : [];
	}
	if (node.type === "lexical_declaration" || node.type === "variable_declaration") {
		// Destructuring patterns are skipped; only identifier declarators name a symbol.
		return node.namedChildren.flatMap((declarator) => {
			if (declarator.type !== "variable_declarator") return [];
			const name = declarator.childForFieldName("name");
			return name?.type === "identifier" ? [name.text] : [];
		});
	}
	if (!TYPESCRIPT_NAMED_DECLARATIONS.has(node.type)) return [];
	const name = node.childForFieldName("name");
	return name ? [name.text] : [];
}

/**
 * TypeScript-only extensions parse with the `typescript` grammar, which rejects
 * JSX (matching TypeScript's `.ts` semantics). Every other extension — `.tsx`
 * and the JavaScript family `.js`/`.mjs`/`.cjs`/`.jsx` — parses with `tsx`,
 * because JavaScript sources may contain JSX.
 */
const TYPESCRIPT_ONLY_EXTENSIONS: ReadonlySet<string> = new Set([
	".d.mts",
	".d.cts",
	".d.ts",
	".ts",
]);

/**
 * `tree-sitter-typescript@0.23.2` predates TypeScript 5.0's `export type * from`
 * and `export type * as ns from`: it parses the statement as an
 * `export_statement` whose `type` keyword becomes an `ERROR` node wrapping the
 * lone anonymous `type` token, with the `*` / `namespace_export` and `source`
 * string intact. This recognizes exactly that shape so type-only barrels parse
 * while any other error fails.
 */
function isExportTypeStarGrammarGap(node: Parser.SyntaxNode): boolean {
	if (node.type !== "ERROR" || node.text !== "type") return false;
	if (node.childCount !== 1 || node.namedChildCount !== 0 || node.child(0)?.type !== "type") {
		return false;
	}
	const statement = node.parent;
	if (statement?.type !== "export_statement") return false;
	const source = statement.childForFieldName("source");
	if (source?.type !== "string" || source.hasError) return false;
	const shape = statement.children.map((child) => child.type);
	return (
		(shape.length === 6 || shape.length === 5) &&
		shape[0] === "export" &&
		statement.children[1]?.id === node.id &&
		(shape[2] === "*" || shape[2] === "namespace_export") &&
		shape[3] === "from" &&
		statement.children[4]?.id === source.id &&
		(shape.length === 5 || shape[5] === ";")
	);
}

/** True when every ERROR/MISSING node is the `export type *` grammar gap. */
function hasOnlyTolerableTypeScriptErrors(root: Parser.SyntaxNode): boolean {
	const pending = [root];
	let sawError = false;
	while (pending.length > 0) {
		const node = pending.pop();
		if (!node) break;
		if (node.isMissing) return false;
		if (node.type === "ERROR") {
			if (!isExportTypeStarGrammarGap(node)) return false;
			sawError = true;
			continue;
		}
		for (const child of node.children) {
			if (child.hasError || child.isMissing) pending.push(child);
		}
	}
	return sawError;
}

/** Extract supported top-level TypeScript/JavaScript declaration names as source offsets. */
function extractTypeScriptStructure(source: string, path: string): ExtractedSymbol[] {
	const extension = extensionForPath(path);
	if (!extension) return [];
	const parser = createTreeSitterParser(
		TYPESCRIPT_ONLY_EXTENSIONS.has(extension) ? "typescript" : "tsx",
	);
	const tree = parser.parse(source);
	if (tree.rootNode.hasError && !hasOnlyTolerableTypeScriptErrors(tree.rootNode)) {
		throw new Error(SOURCE_STRUCTURE_PARSE_ERROR);
	}
	// Comments are sibling nodes, so a statement's startIndex already skips leading
	// trivia; decorators are children of the statement, so they anchor it.
	return tree.rootNode.namedChildren.flatMap((statement) =>
		typeScriptDeclarationNames(statement).map((name) => ({ name, offset: statement.startIndex })),
	);
}

function parserExtractor(
	language: TreeSitterGrammarId,
	nodeTypes: readonly string[],
	nameField = "name",
): StructureExtractor {
	return (source) => {
		const parser = createTreeSitterParser(language);
		const tree = parser.parse(source);
		if (tree.rootNode.hasError) throw new Error(SOURCE_STRUCTURE_PARSE_ERROR);
		return tree.rootNode.namedChildren.flatMap((node) => {
			if (node.type === "decorated_definition") {
				const definition = node.childForFieldName("definition");
				const name = definition?.childForFieldName(nameField);
				return definition &&
					name &&
					["class_definition", "function_definition"].includes(definition.type)
					? [{ name: name.text, offset: node.startIndex }]
					: [];
			}
			if (node.type === "expression_statement") {
				const assignment = node.namedChild(0);
				const name = assignment?.childForFieldName("left");
				return assignment?.type === "assignment" && name?.type === "identifier"
					? [{ name: name.text, offset: node.startIndex }]
					: [];
			}
			if (
				node.type === "const_declaration" ||
				node.type === "var_declaration" ||
				node.type === "type_declaration"
			) {
				const specs = node.namedChildren.flatMap((child) =>
					child.type.endsWith("_spec_list") ? child.namedChildren : [child],
				);
				return specs.flatMap((spec) => {
					const name = spec.childForFieldName(nameField);
					return name ? [{ name: name.text, offset: node.startIndex }] : [];
				});
			}
			if (!nodeTypes.includes(node.type)) return [];
			if (node.type === "impl_item") {
				const trait = node.childForFieldName("trait")?.text;
				const type = node.childForFieldName("type")?.text;
				const name = trait && type ? `${trait} for ${type}` : type;
				return name ? [{ name, offset: node.startIndex }] : [];
			}
			const name = node.childForFieldName(nameField);
			return name ? [{ name: name.text, offset: node.startIndex }] : [];
		});
	};
}

const extractPythonStructure = parserExtractor("python", [
	"class_definition",
	"function_definition",
]);
const extractGoStructure = parserExtractor("go", [
	"type_declaration",
	"function_declaration",
	"method_declaration",
]);
const extractRustStructure = parserExtractor("rust", [
	"struct_item",
	"enum_item",
	"union_item",
	"function_item",
	"trait_item",
	"impl_item",
	"type_item",
	"mod_item",
	"static_item",
	"const_item",
]);

const extractJavaStructure = parserExtractor("java", [
	"class_declaration",
	"interface_declaration",
	"enum_declaration",
	"record_declaration",
	"annotation_type_declaration",
]);
function parserExtractorWithName(
	language: TreeSitterGrammarId,
	nodeTypes: readonly string[],
	nameForNode: (node: Parser.SyntaxNode) => string | undefined,
): StructureExtractor {
	return (source) => {
		const parser = createTreeSitterParser(language);
		const tree = parser.parse(source);
		if (tree.rootNode.hasError) throw new Error(SOURCE_STRUCTURE_PARSE_ERROR);
		return tree.rootNode.namedChildren.flatMap((node) => {
			if (!nodeTypes.includes(node.type)) return [];
			const name = nameForNode(node);
			return name ? [{ name, offset: node.startIndex }] : [];
		});
	};
}

const extractKotlinStructure = parserExtractorWithName(
	"kotlin",
	[
		"class_declaration",
		"object_declaration",
		"function_declaration",
		"property_declaration",
		"type_alias",
	],
	(node) => {
		if (node.type === "property_declaration") {
			return node.descendantsOfType("simple_identifier")[0]?.text;
		}
		const identifier = node.namedChildren.find((child) =>
			["simple_identifier", "type_identifier"].includes(child.type),
		);
		return identifier?.text;
	},
);

function declaratorName(node: Parser.SyntaxNode): string | undefined {
	if (
		node.type === "identifier" ||
		node.type === "field_identifier" ||
		node.type === "qualified_identifier"
	) {
		return node.text;
	}
	for (const child of node.namedChildren) {
		const name = declaratorName(child);
		if (name) return name;
	}
	return undefined;
}

const extractCStructure = parserExtractorWithName(
	"c",
	["struct_specifier", "union_specifier", "enum_specifier", "function_definition"],
	(node) =>
		node.childForFieldName("name")?.text ??
		declaratorName(node.childForFieldName("declarator") ?? node),
);

const extractCppStructure = parserExtractorWithName(
	"cpp",
	[
		"class_specifier",
		"struct_specifier",
		"union_specifier",
		"enum_specifier",
		"namespace_definition",
		"function_definition",
	],
	(node) =>
		node.childForFieldName("name")?.text ??
		declaratorName(node.childForFieldName("declarator") ?? node),
);

/**
 * See packages/shared/scripts/probe-read-structure-grammars.ts. C#, PHP, Lua,
 * and SQL remain scanner-backed because their locked bindings fail the
 * synchronous Bun loading path. Kotlin, C, and C++ passed that probe and use
 * parser extractors.
 */
const CSHARP_MODS =
	"public|private|protected|internal|static|abstract|sealed|partial|async|new|unsafe|readonly|ref|file";
const CSHARP_DECLARATION = new RegExp(
	`^(?:[ \\t]*(?:${CSHARP_MODS})(?:[ \\t]+(?:${CSHARP_MODS}))*[ \\t]+)?(?:class|interface|struct|enum|record(?:[ \\t]+(?:class|struct))?|delegate)[ \\t]+([A-Za-z_][\\w]*)|^[ \\t]*namespace[ \\t]+([A-Za-z_][\\w.]*)`,
	"gm",
);

const extractCSharpStructure: StructureExtractor = (source) => {
	const symbols: ExtractedSymbol[] = [];
	for (const match of source.matchAll(CSHARP_DECLARATION)) {
		const name = match[1] ?? match[2];
		if (name) symbols.push({ name, offset: match.index ?? 0 });
	}
	return symbols;
};
const extractSwiftStructure = parserExtractor("swift", [
	"class_declaration",
	"protocol_declaration",
	"function_declaration",
	"property_declaration",
	"typealias_declaration",
]);

const extractLuaStructure: StructureExtractor = (source) => {
	const symbols: ExtractedSymbol[] = [];
	const declaration =
		/^(?:local\s+)?function\s+([A-Za-z_][\w]*(?:[.:][A-Za-z_][\w]*)?)|^(?:local\s+)?([A-Za-z_][\w]*)\s*=/gm;
	for (const match of source.matchAll(declaration)) {
		const name = match[1] ?? match[2];
		if (name) symbols.push({ name, offset: match.index ?? 0 });
	}
	return symbols;
};

const extractShellStructure: StructureExtractor = (source) => {
	const parser = createTreeSitterParser("bash");
	const tree = parser.parse(source);
	if (tree.rootNode.hasError) throw new Error(SOURCE_STRUCTURE_PARSE_ERROR);
	return tree.rootNode.namedChildren.flatMap((node) => {
		if (node.type === "function_definition") {
			const name = node.childForFieldName("name");
			return name ? [{ name: name.text, offset: node.startIndex }] : [];
		}
		if (node.type === "variable_assignment") {
			const name = node.childForFieldName("name");
			return name ? [{ name: name.text, offset: node.startIndex }] : [];
		}
		return [];
	});
};

const extractSqlStructure: StructureExtractor = (source) => {
	const statement =
		/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|(?:UNIQUE\s+)?INDEX|(?:OR\s+REPLACE\s+)?FUNCTION|TYPE|DOMAIN)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[A-Za-z_][\w$]*\.)?([A-Za-z_][\w$]*)/gi;
	const symbols: ExtractedSymbol[] = [];
	for (const match of source.matchAll(statement)) {
		const name = match[1];
		if (name) symbols.push({ name, offset: match.index ?? 0 });
	}
	return symbols;
};

const extractRubyStructure: StructureExtractor = (source) => {
	const parser = createTreeSitterParser("ruby");
	const tree = parser.parse(source);
	if (tree.rootNode.hasError) throw new Error(SOURCE_STRUCTURE_PARSE_ERROR);
	return tree.rootNode.namedChildren.flatMap((node) => {
		if (node.type === "assignment") {
			const name = node.childForFieldName("left");
			return name?.type === "constant" ? [{ name: name.text, offset: node.startIndex }] : [];
		}
		if (!["class", "module", "method", "singleton_method"].includes(node.type)) return [];
		const name = node.childForFieldName("name");
		return name ? [{ name: name.text, offset: node.startIndex }] : [];
	});
};

const extractPhpStructure: StructureExtractor = (source) => {
	const symbols: ExtractedSymbol[] = [];
	const declaration =
		/^\s*(?:namespace\s+([A-Za-z_][\w\\]*)|(?:abstract\s+|final\s+|readonly\s+)?(?:class|interface|trait|enum)\s+([A-Za-z_][\w]*)|function\s+([A-Za-z_][\w]*)|const\s+([A-Za-z_][\w]*))/gm;
	for (const match of source.matchAll(declaration)) {
		const name = match[1] ?? match[2] ?? match[3] ?? match[4];
		if (name) symbols.push({ name, offset: match.index ?? 0 });
	}
	return symbols;
};

const EXTRACTORS: ReadonlyMap<string, StructureExtractor> = new Map([
	...TYPESCRIPT_EXTENSIONS.map((extension) => [extension, extractTypeScriptStructure] as const),
	...PYTHON_EXTENSIONS.map((extension) => [extension, extractPythonStructure] as const),
	...GO_EXTENSIONS.map((extension) => [extension, extractGoStructure] as const),
	...RUST_EXTENSIONS.map((extension) => [extension, extractRustStructure] as const),
	...RUBY_EXTENSIONS.map((extension) => [extension, extractRubyStructure] as const),
	...PHP_EXTENSIONS.map((extension) => [extension, extractPhpStructure] as const),
	...JAVA_EXTENSIONS.map((extension) => [extension, extractJavaStructure] as const),
	...KOTLIN_EXTENSIONS.map((extension) => [extension, extractKotlinStructure] as const),
	...C_EXTENSIONS.map((extension) => [extension, extractCStructure] as const),
	...CPP_EXTENSIONS.map((extension) => [extension, extractCppStructure] as const),
	...CSHARP_EXTENSIONS.map((extension) => [extension, extractCSharpStructure] as const),
	...SWIFT_EXTENSIONS.map((extension) => [extension, extractSwiftStructure] as const),
	...LUA_EXTENSIONS.map((extension) => [extension, extractLuaStructure] as const),
	...SHELL_EXTENSIONS.map((extension) => [extension, extractShellStructure] as const),
	...SQL_EXTENSIONS.map((extension) => [extension, extractSqlStructure] as const),
]);

/**
 * Languages whose grammars load through the synchronous Bun path, so a full
 * syntax tree (not a scanner outline) is available for code-intelligence work.
 * C#, PHP, Lua, and SQL stay scanner-backed and are absent here. Values are
 * grammar ids resolved lazily by `tree-sitter-grammars.ts`.
 */
const TREE_SITTER_LANGUAGES = {
	typescript: "typescript",
	tsx: "tsx",
	javascript: "tsx",
	python: "python",
	go: "go",
	rust: "rust",
	ruby: "ruby",
	java: "java",
	kotlin: "kotlin",
	c: "c",
	cpp: "cpp",
	swift: "swift",
	bash: "bash",
} as const satisfies Record<string, TreeSitterGrammarId>;

export type TreeSitterLanguageName = keyof typeof TREE_SITTER_LANGUAGES;

export const TREE_SITTER_LANGUAGE_NAMES = Object.keys(
	TREE_SITTER_LANGUAGES,
) as readonly TreeSitterLanguageName[];

const EXTENSIONS_BY_LANGUAGE_NAME: ReadonlyArray<
	readonly [TreeSitterLanguageName, readonly string[]]
> = [
	["typescript", [...TYPESCRIPT_ONLY_EXTENSIONS]],
	["tsx", [".tsx"]],
	["javascript", [".jsx", ".mjs", ".cjs", ".js"]],
	["python", PYTHON_EXTENSIONS],
	["go", GO_EXTENSIONS],
	["rust", RUST_EXTENSIONS],
	["ruby", RUBY_EXTENSIONS],
	["java", JAVA_EXTENSIONS],
	["kotlin", KOTLIN_EXTENSIONS],
	["c", C_EXTENSIONS],
	["cpp", CPP_EXTENSIONS],
	["swift", SWIFT_EXTENSIONS],
	["bash", SHELL_EXTENSIONS],
];

const LANGUAGE_NAME_BY_EXTENSION: ReadonlyMap<string, TreeSitterLanguageName> = new Map(
	EXTENSIONS_BY_LANGUAGE_NAME.flatMap(([name, extensions]) =>
		extensions.map((extension) => [extension, name] as const),
	),
);

/** The parser-backed language for a path's extension, or undefined when none is registered. */
export function treeSitterLanguageNameForPath(path: string): TreeSitterLanguageName | undefined {
	const extension = extensionForPath(path);
	return extension ? LANGUAGE_NAME_BY_EXTENSION.get(extension) : undefined;
}

export function isTreeSitterLanguageName(name: string): name is TreeSitterLanguageName {
	return Object.hasOwn(TREE_SITTER_LANGUAGES, name);
}

/** The grammar for a language. Throws a clean unavailable error when its native addon cannot load. */
export function treeSitterLanguage(name: TreeSitterLanguageName): TreeSitterLanguage {
	return loadTreeSitterGrammar(TREE_SITTER_LANGUAGES[name]);
}

/** The grammar id backing a language name. */
export function treeSitterGrammarIdForLanguage(name: TreeSitterLanguageName): TreeSitterGrammarId {
	return TREE_SITTER_LANGUAGES[name];
}

function lineStarts(source: string): number[] {
	const starts = [0];
	for (let index = 0; index < source.length; index++) {
		if (source[index] === "\n") starts.push(index + 1);
	}
	return starts;
}

function lineForOffset(starts: readonly number[], offset: number): number {
	let low = 0;
	let high = starts.length;
	while (low + 1 < high) {
		const middle = Math.floor((low + high) / 2);
		if ((starts[middle] ?? 0) <= offset) low = middle;
		else high = middle;
	}
	return low;
}

function assertInputSize(source: string): void {
	if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_STRUCTURE_INPUT_BYTES) {
		throw new Error(SOURCE_STRUCTURE_INPUT_LIMIT_ERROR);
	}
}

/**
 * Extract a flat, hashline-compatible outline. Unregistered extensions return
 * no symbols; parsing never falls through to another language extractor.
 */
export function extractSourceStructure(source: string, path = "structure.ts"): StructureSymbol[] {
	assertInputSize(source);
	const normalized = source.replace(/\r\n/g, "\n");
	const extension = extensionForPath(path);
	if (!extension) return [];
	const extractor = EXTRACTORS.get(extension);
	if (!extractor) return [];

	let extracted: ExtractedSymbol[];
	try {
		extracted = extractor(normalized, path);
	} catch (err) {
		// A grammar whose native addon is missing on this host is not a parse error.
		if (isTreeSitterUnavailableError(err)) throw err;
		throw new Error(SOURCE_STRUCTURE_PARSE_ERROR);
	}

	const lines = normalized.split("\n");
	const starts = lineStarts(normalized);
	return extracted.map(({ name, offset }) => {
		const line = lineForOffset(starts, offset);
		return { name, anchor: `${line + 1}:${computeLineHash(lines[line] ?? "")}` };
	});
}

export function formatSourceStructure(
	source: string,
	path = "structure.ts",
	maxBytes = MAX_STRUCTURE_OUTPUT_BYTES,
): string {
	const lines: string[] = [];
	for (const symbol of extractSourceStructure(source, path)) {
		const line = `${symbol.anchor}|${symbol.name}`;
		if (Buffer.byteLength([...lines, line].join("\n"), "utf8") > maxBytes) {
			const marker = "[truncated; structure output limit reached]";
			while (
				lines.length > 0 &&
				Buffer.byteLength([...lines, marker].join("\n"), "utf8") > maxBytes
			) {
				lines.pop();
			}
			return [...lines, marker].join("\n");
		}
		lines.push(line);
	}
	return lines.join("\n");
}
