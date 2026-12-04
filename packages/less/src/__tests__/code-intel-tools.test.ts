import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeLineHash } from "@bound/shared";
import { createAstQueryTool, createFindSymbolTool } from "../tools/code-intel";
import type { ToolResult } from "../tools/types";

const SOURCE = [
	"export function greet(name: string) {",
	"  return name;",
	"}",
	"greet('a'); // greet",
].join("\n");

function text(result: ToolResult): string {
	return result.content
		.slice(1)
		.map((block) => (block.type === "text" ? block.text : ""))
		.join("\n");
}

describe("boundless code-intel tools", () => {
	let root: string;
	const signal = new AbortController().signal;
	const findSymbol = createFindSymbolTool("testhost");
	const astQuery = createAstQueryTool("testhost");

	beforeEach(() => {
		root = join(tmpdir(), `boundless-code-intel-${randomBytes(4).toString("hex")}`);
		mkdirSync(join(root, "src"), { recursive: true });
		mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
		writeFileSync(join(root, "src", "a.ts"), SOURCE);
		writeFileSync(join(root, "src", "b.py"), "def greet():\n    pass\n");
		writeFileSync(join(root, "node_modules", "dep", "index.js"), "function greet() {}\n");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("finds definitions and references with edit-ready anchors and provenance", async () => {
		const result = await findSymbol({ symbol: "greet" }, signal, root);
		expect(result.isError).toBeUndefined();
		const first = result.content[0];
		expect(first?.type === "text" && first.text).toContain("tool=boundless_find_symbol");
		const lines = SOURCE.split("\n");
		expect(text(result)).toBe(
			[
				`src/a.ts:1:${computeLineHash(lines[0] ?? "")}:definition:${lines[0]}`,
				`src/a.ts:4:${computeLineHash(lines[3] ?? "")}:reference:${lines[3]}`,
				`src/b.py:1:${computeLineHash("def greet():")}:definition:def greet():`,
				"",
				"3 matches (2 definitions, 1 reference) in 2 files (2 files searched)",
			].join("\n"),
		);
	});

	it("honors kind, path scoping, cwd, and max_results", async () => {
		const refs = await findSymbol({ symbol: "greet", kind: "reference" }, signal, root);
		expect(text(refs)).toContain("1 match (0 definitions, 1 reference)");
		const scoped = await findSymbol({ symbol: "greet", path: "src/b.py" }, signal, root);
		expect(text(scoped)).toContain("in 1 file (1 file searched)");
		const viaCwd = await findSymbol({ symbol: "greet", cwd: "src", paths: ["a.ts"] }, signal, root);
		expect(text(viaCwd)).toStartWith("a.ts:1:");
		const capped = await findSymbol({ symbol: "greet", max_results: 1 }, signal, root);
		expect(text(capped)).toContain("results truncated");
	});

	it("rejects invalid arguments", async () => {
		expect((await findSymbol({}, signal, root)).isError).toBe(true);
		const badKind = await findSymbol({ symbol: "x", kind: "both" }, signal, root);
		expect(text(badKind)).toContain("kind must be one of");
		const badPaths = await findSymbol({ symbol: "x", paths: "src" }, signal, root);
		expect(text(badPaths)).toBe("Error: paths must be an array of path strings");
	});

	it("runs presets and S-expression queries", async () => {
		const functions = await astQuery({ query: "functions" }, signal, root);
		expect(text(functions)).toContain("src/a.ts:1:");
		expect(text(functions)).toContain(":function_declaration:");
		expect(text(functions)).toContain("src/b.py:1:");
		const calls = await astQuery(
			{ query: "(call_expression function: (identifier) @callee)", language: "typescript" },
			signal,
			root,
		);
		expect(text(calls)).toContain(
			`src/a.ts:4:${computeLineHash(SOURCE.split("\n")[3] ?? "")}:callee:`,
		);
	});

	it("surfaces invalid queries as errors", async () => {
		const invalid = await astQuery({ query: "(call_expression @x" }, signal, root);
		expect(invalid.isError).toBe(true);
		expect(text(invalid)).toStartWith("Error: Invalid query:");
		const language = await astQuery({ query: "calls", language: "cobol" }, signal, root);
		expect(text(language)).toContain('Unknown language "cobol"');
		expect((await astQuery({ query: "" }, signal, root)).isError).toBe(true);
	});
});
