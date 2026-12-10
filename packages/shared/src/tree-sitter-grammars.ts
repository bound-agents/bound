/**
 * Lazy, failure-tolerant loading of the Tree-sitter runtime and its native
 * grammar addons.
 *
 * Every grammar ships a native `.node` addon resolved by `node-gyp-build` when
 * its package module is evaluated. A static `import` evaluates that module at
 * startup, so a single grammar without a native build for the host (for
 * example `tree-sitter-kotlin` on Windows, which publishes no prebuilds) used
 * to abort every binary that transitively imports `@bound/shared` — including
 * `bound --version` and `boundctl --help` (#428).
 *
 * Each loader below is a thunk around a literal `require()`, so `bun build
 * --compile` still embeds the package (and its addon) while deferring module
 * evaluation until a parser is actually needed. Load outcomes are cached: a
 * grammar that fails once reports itself unavailable instead of retrying the
 * native load on every call.
 *
 * `scripts/tree-sitter-native-staging.ts` reads the `require()` specifiers in
 * this file to discover which native packages to audit and stage for release builds.
 */
import type ParserModule from "tree-sitter";

/** The `tree-sitter` runtime export: the `Parser` class plus its `Query` namespace. */
export type TreeSitterParserClass = typeof ParserModule;

/** Grammar handle accepted by `Parser.setLanguage` and `new Parser.Query`. */
export type TreeSitterLanguage = NonNullable<Parameters<ParserModule["setLanguage"]>[0]>;

/** Prefix of every error raised when a Tree-sitter native addon cannot load. */
export const TREE_SITTER_UNAVAILABLE_ERROR = "tree-sitter native support unavailable";

type GrammarLoaders = {
	typescript: () => unknown;
	tsx: () => unknown;
	python: () => unknown;
	go: () => unknown;
	rust: () => unknown;
	ruby: () => unknown;
	java: () => unknown;
	kotlin: () => unknown;
	c: () => unknown;
	cpp: () => unknown;
	swift: () => unknown;
	bash: () => unknown;
	powershell: () => unknown;
};

/** Grammar identities known to the loader (one per native grammar export). */
export type TreeSitterGrammarId = keyof GrammarLoaders;

const DEFAULT_RUNTIME_LOADER = (): unknown => require("tree-sitter");

const DEFAULT_GRAMMAR_LOADERS: GrammarLoaders = {
	typescript: () => require("tree-sitter-typescript").typescript,
	tsx: () => require("tree-sitter-typescript").tsx,
	python: () => require("tree-sitter-python"),
	go: () => require("tree-sitter-go"),
	rust: () => require("tree-sitter-rust"),
	ruby: () => require("tree-sitter-ruby"),
	java: () => require("tree-sitter-java"),
	kotlin: () => require("tree-sitter-kotlin"),
	c: () => require("tree-sitter-c"),
	cpp: () => require("tree-sitter-cpp"),
	swift: () => require("tree-sitter-swift"),
	bash: () => require("tree-sitter-bash"),
	// Upstream ships an ESM loader with top-level await, which Bun cannot
	// require(); patches/tree-sitter-powershell@0.26.6.patch restores
	// the CommonJS static-prebuild loader every other grammar uses.
	powershell: () => require("tree-sitter-powershell"),
};

type LoadOutcome<T> = { ok: true; value: T } | { ok: false; error: Error };

let runtimeLoader: () => unknown = DEFAULT_RUNTIME_LOADER;
let grammarLoaders: GrammarLoaders = { ...DEFAULT_GRAMMAR_LOADERS };
let runtimeOutcome: LoadOutcome<TreeSitterParserClass> | undefined;
const grammarOutcomes = new Map<TreeSitterGrammarId, LoadOutcome<TreeSitterLanguage>>();

function unavailable(subject: string, cause: unknown): Error {
	const detail = cause instanceof Error ? cause.message : String(cause);
	const firstLine = detail.split("\n")[0]?.trim() || "unknown error";
	return new Error(`${TREE_SITTER_UNAVAILABLE_ERROR}: ${subject} (${firstLine})`, { cause });
}

function unwrapDefault(value: unknown): unknown {
	if (value && typeof value === "object" && "default" in value) {
		return (value as { default: unknown }).default ?? value;
	}
	return value;
}

function loadRuntime(): LoadOutcome<TreeSitterParserClass> {
	if (runtimeOutcome) return runtimeOutcome;
	try {
		const Parser = unwrapDefault(runtimeLoader());
		if (typeof Parser !== "function") throw new Error("runtime export is not a constructor");
		runtimeOutcome = { ok: true, value: Parser as TreeSitterParserClass };
	} catch (err) {
		runtimeOutcome = { ok: false, error: unavailable("runtime", err) };
	}
	return runtimeOutcome;
}

function loadGrammar(id: TreeSitterGrammarId): LoadOutcome<TreeSitterLanguage> {
	const cached = grammarOutcomes.get(id);
	if (cached) return cached;
	let outcome: LoadOutcome<TreeSitterLanguage>;
	try {
		const language = unwrapDefault(grammarLoaders[id]());
		if (!language) throw new Error("grammar export is empty");
		outcome = { ok: true, value: language as TreeSitterLanguage };
	} catch (err) {
		outcome = { ok: false, error: unavailable(`${id} grammar`, err) };
	}
	grammarOutcomes.set(id, outcome);
	return outcome;
}

/** The Tree-sitter `Parser` class. Throws a clean unavailable error when the runtime addon cannot load. */
export function treeSitterParserClass(): TreeSitterParserClass {
	const outcome = loadRuntime();
	if (!outcome.ok) throw outcome.error;
	return outcome.value;
}

/** A grammar handle. Throws a clean unavailable error when its native addon cannot load. */
export function loadTreeSitterGrammar(id: TreeSitterGrammarId): TreeSitterLanguage {
	const outcome = loadGrammar(id);
	if (!outcome.ok) throw outcome.error;
	return outcome.value;
}

/** True when both the runtime and the grammar load on this host. Never throws. */
export function isTreeSitterGrammarAvailable(id: TreeSitterGrammarId): boolean {
	return loadRuntime().ok && loadGrammar(id).ok;
}

/** A fresh parser bound to the grammar. Throws a clean unavailable error on load failure. */
export function createTreeSitterParser(id: TreeSitterGrammarId): ParserModule {
	const Parser = treeSitterParserClass();
	const parser = new Parser();
	parser.setLanguage(loadTreeSitterGrammar(id));
	return parser;
}

/** True when `err` came from a Tree-sitter native load failure. */
export function isTreeSitterUnavailableError(err: unknown): boolean {
	return err instanceof Error && err.message.startsWith(TREE_SITTER_UNAVAILABLE_ERROR);
}

/**
 * Test seam: replace the runtime and/or grammar loaders and clear cached load
 * outcomes. Call {@link resetTreeSitterLoadersForTesting} to restore defaults.
 */
export function setTreeSitterLoadersForTesting(overrides: {
	runtime?: () => unknown;
	grammars?: Partial<GrammarLoaders>;
}): void {
	runtimeLoader = overrides.runtime ?? runtimeLoader;
	grammarLoaders = { ...grammarLoaders, ...overrides.grammars };
	runtimeOutcome = undefined;
	grammarOutcomes.clear();
}

export function resetTreeSitterLoadersForTesting(): void {
	runtimeLoader = DEFAULT_RUNTIME_LOADER;
	grammarLoaders = { ...DEFAULT_GRAMMAR_LOADERS };
	runtimeOutcome = undefined;
	grammarOutcomes.clear();
}
