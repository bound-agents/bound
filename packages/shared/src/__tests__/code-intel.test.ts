import { describe, expect, it } from "bun:test";
import {
	AST_QUERY_PRESETS,
	type CodeIntelMatch,
	findSymbols,
	formatCodeIntelResults,
	queryStructure,
} from "../code-intel";
import { computeLineHash } from "../hashline";
import { treeSitterLanguageNameForPath } from "../read-structure";

const TS_SOURCE = [
	"import { helper } from './helper';",
	"export function greet(name: string): string {",
	"  // greet is mentioned in a comment",
	"  return helper(name) + 'greet';",
	"}",
	"const result = greet('a');",
	"class Greeter { greet() { return this.greet(); } }",
].join("\n");

const PY_SOURCE = [
	"def greet(name):",
	"    return greet(name)",
	"greet = None",
	"class Greeter:",
	"    pass",
].join("\n");

const GO_SOURCE = ["package main", "func greet(a int) { b := a; greet(b) }"].join("\n");

const FILES = [
	{ path: "src/a.ts", content: TS_SOURCE },
	{ path: "src/b.py", content: PY_SOURCE },
	{ path: "src/c.go", content: GO_SOURCE },
	{ path: "README.md", content: "greet greet greet" },
];

function summarize(matches: CodeIntelMatch[]): string[] {
	return matches.map((m) => `${m.path}:${m.line}:${m.kind}`);
}

describe("treeSitterLanguageNameForPath", () => {
	it("maps extensions to parser-backed languages", () => {
		expect(treeSitterLanguageNameForPath("x.ts")).toBe("typescript");
		expect(treeSitterLanguageNameForPath("x.d.ts")).toBe("typescript");
		expect(treeSitterLanguageNameForPath("x.tsx")).toBe("tsx");
		expect(treeSitterLanguageNameForPath("x.mjs")).toBe("javascript");
		expect(treeSitterLanguageNameForPath("x.sh")).toBe("bash");
		expect(treeSitterLanguageNameForPath("x.php")).toBeUndefined();
		expect(treeSitterLanguageNameForPath("x.md")).toBeUndefined();
	});
});

describe("findSymbols", () => {
	it("classifies definitions and references across languages", () => {
		const result = findSymbols(FILES, { symbol: "greet" });
		expect(summarize(result.matches)).toEqual([
			"src/a.ts:2:definition",
			"src/a.ts:6:reference",
			"src/a.ts:7:definition",
			"src/a.ts:7:reference",
			"src/b.py:1:definition",
			"src/b.py:2:reference",
			"src/b.py:3:definition",
			"src/c.go:2:definition",
			"src/c.go:2:reference",
		]);
		expect(result.filesSearched).toBe(3);
		expect(result.filesMatched).toBe(3);
		expect(result.truncated).toBe(false);
	});

	it("never matches comments or strings", () => {
		const result = findSymbols([{ path: "a.ts", content: TS_SOURCE }], { symbol: "greet" });
		expect(result.matches.some((m) => m.line === 3 || m.line === 4)).toBe(false);
	});

	it("filters by kind", () => {
		const defs = findSymbols(FILES, { symbol: "greet", kind: "definition" });
		expect(defs.matches.every((m) => m.kind === "definition")).toBe(true);
		expect(defs.matches).toHaveLength(5);
		const refs = findSymbols(FILES, { symbol: "greet", kind: "reference" });
		expect(refs.matches.every((m) => m.kind === "reference")).toBe(true);
		expect(refs.matches).toHaveLength(4);
	});

	it("supports case-insensitive and prefix matching", () => {
		expect(findSymbols(FILES, { symbol: "GREETER" }).matches).toHaveLength(0);
		expect(
			summarize(findSymbols(FILES, { symbol: "GREETER", caseInsensitive: true }).matches),
		).toEqual(["src/a.ts:7:definition", "src/b.py:4:definition"]);
		const prefixed = findSymbols(FILES, { symbol: "Greet", prefix: true });
		expect(summarize(prefixed.matches)).toEqual(["src/a.ts:7:definition", "src/b.py:4:definition"]);
	});

	it("classifies parameters, imports, and bindings", () => {
		const helper = findSymbols([{ path: "a.ts", content: TS_SOURCE }], { symbol: "helper" });
		expect(summarize(helper.matches)).toEqual(["a.ts:1:reference", "a.ts:4:reference"]);
		const name = findSymbols([{ path: "a.ts", content: TS_SOURCE }], { symbol: "name" });
		expect(summarize(name.matches)).toEqual(["a.ts:2:definition", "a.ts:4:reference"]);
		const goB = findSymbols([{ path: "c.go", content: GO_SOURCE }], { symbol: "b" });
		expect(summarize(goB.matches)).toEqual(["c.go:2:definition", "c.go:2:reference"]);
	});

	it("handles shell functions and variables", () => {
		const script = "deploy() { echo $TARGET; }\nTARGET=prod\ndeploy\n";
		const fn = findSymbols([{ path: "x.sh", content: script }], { symbol: "deploy" });
		expect(summarize(fn.matches)).toEqual(["x.sh:1:definition", "x.sh:3:reference"]);
		const variable = findSymbols([{ path: "x.sh", content: script }], { symbol: "TARGET" });
		expect(summarize(variable.matches)).toEqual(["x.sh:1:reference", "x.sh:2:definition"]);
	});

	it("returns hashline anchors that match the source line", () => {
		const result = findSymbols([{ path: "a.ts", content: TS_SOURCE }], { symbol: "result" });
		const lines = TS_SOURCE.split("\n");
		expect(result.matches).toHaveLength(1);
		const [match] = result.matches;
		expect(match?.line).toBe(6);
		expect(match?.column).toBe(7);
		expect(match?.hash).toBe(computeLineHash(lines[5] ?? ""));
		expect(match?.preview).toBe(lines[5]);
	});

	it("caps results and reports truncation", () => {
		const content = Array.from({ length: 50 }, () => "x();").join("\n");
		const result = findSymbols([{ path: "a.ts", content }], { symbol: "x", maxResults: 10 });
		expect(result.matches).toHaveLength(10);
		expect(result.truncated).toBe(true);
		expect(formatCodeIntelResults(result)).toContain("results truncated");
	});

	it("honours maxResults above the old 1000 ceiling", () => {
		const content = Array.from({ length: 1500 }, () => "x();").join("\n");
		const result = findSymbols([{ path: "a.ts", content }], { symbol: "x", maxResults: 10_000 });
		expect(result.matches).toHaveLength(1500);
		expect(result.truncated).toBe(false);
	});

	it("rejects maxResults below 1", () => {
		const content = "x();";
		expect(() => findSymbols([{ path: "a.ts", content }], { symbol: "x", maxResults: 0 })).toThrow(
			"maxResults must be a finite number >= 1",
		);
		expect(() =>
			queryStructure([{ path: "a.ts", content }], { query: "calls", maxResults: -3 }),
		).toThrow("maxResults must be a finite number >= 1");
	});

	it("rejects an empty symbol", () => {
		expect(() => findSymbols(FILES, { symbol: "" })).toThrow("symbol must be a non-empty string");
	});
});

describe("queryStructure", () => {
	it("runs the functions preset", () => {
		const result = queryStructure(FILES, { query: "functions" });
		expect(summarize(result.matches)).toEqual([
			"src/a.ts:2:function_declaration",
			"src/a.ts:7:method_definition",
			"src/b.py:1:function_definition",
			"src/c.go:2:function_declaration",
		]);
	});

	it("runs the imports and classes presets", () => {
		expect(summarize(queryStructure(FILES, { query: "imports" }).matches)).toEqual([
			"src/a.ts:1:import_statement",
		]);
		expect(summarize(queryStructure(FILES, { query: "classes" }).matches)).toEqual([
			"src/a.ts:7:class_declaration",
			"src/b.py:4:class_definition",
		]);
		expect(Object.keys(AST_QUERY_PRESETS).sort()).toEqual([
			"calls",
			"classes",
			"exports",
			"functions",
			"imports",
		]);
	});

	it("matches bare node types", () => {
		const result = queryStructure(FILES, { query: "export_statement, import_statement" });
		expect(summarize(result.matches)).toEqual([
			"src/a.ts:1:import_statement",
			"src/a.ts:2:export_statement",
		]);
	});

	it("runs S-expression queries labeled by capture name", () => {
		const result = queryStructure(FILES, {
			query: "(call_expression function: (identifier) @callee)",
			language: "typescript",
		});
		expect(summarize(result.matches)).toEqual(["src/a.ts:4:callee", "src/a.ts:6:callee"]);
		expect(result.matches[0]?.column).toBe(10);
	});

	it("skips languages where the S-expression does not compile", () => {
		const result = queryStructure(FILES, {
			query: "(call_expression function: (identifier) @callee)",
		});
		expect(result.skippedLanguages).toEqual(["python"]);
		expect(formatCodeIntelResults(result)).toContain("query did not compile for: python");
	});

	it("reports invalid S-expression syntax", () => {
		expect(() => queryStructure(FILES, { query: "(call_expression @x" })).toThrow(
			/^Invalid query: .*languages: typescript, python, go/,
		);
	});

	it("requires a capture in S-expression queries", () => {
		expect(() => queryStructure(FILES, { query: "(call_expression)" })).toThrow(
			"must capture at least one node",
		);
	});

	it("reports node types absent from every scanned grammar", () => {
		expect(() => queryStructure(FILES, { query: "no_such_node" })).toThrow(
			'Invalid query: no node type "no_such_node"',
		);
	});

	it("rejects unknown languages and empty queries", () => {
		expect(() => queryStructure(FILES, { query: "calls", language: "cobol" })).toThrow(
			'Unknown language "cobol"',
		);
		expect(() => queryStructure(FILES, { query: "   " })).toThrow("non-empty");
	});

	it("restricts by language", () => {
		const result = queryStructure(FILES, { query: "functions", language: "python" });
		expect(summarize(result.matches)).toEqual(["src/b.py:1:function_definition"]);
		expect(result.filesSearched).toBe(1);
	});

	it("caps query results", () => {
		const content = Array.from({ length: 30 }, (_, i) => `f${i}();`).join("\n");
		const result = queryStructure([{ path: "a.ts", content }], { query: "calls", maxResults: 5 });
		expect(result.matches).toHaveLength(5);
		expect(result.truncated).toBe(true);
	});
});

describe("formatCodeIntelResults", () => {
	it("renders path:line:hash:kind:preview with a breakdown", () => {
		const text = formatCodeIntelResults(findSymbols(FILES.slice(1, 2), { symbol: "greet" }));
		const lines = PY_SOURCE.split("\n");
		expect(text).toBe(
			[
				`src/b.py:1:${computeLineHash(lines[0] ?? "")}:definition:${lines[0]}`,
				`src/b.py:2:${computeLineHash(lines[1] ?? "")}:reference:${lines[1]}`,
				`src/b.py:3:${computeLineHash(lines[2] ?? "")}:definition:${lines[2]}`,
				"",
				"3 matches (2 definitions, 1 reference) in 1 file (1 file searched)",
			].join("\n"),
		);
	});

	it("renders an empty result", () => {
		expect(formatCodeIntelResults(findSymbols(FILES, { symbol: "absent" }))).toBe(
			"No matches found (0 files searched).",
		);
	});
});
