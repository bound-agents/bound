import { beforeEach, describe, expect, it } from "bun:test";
import { InMemoryFs } from "@bound/sandbox";
import { computeLineHash } from "@bound/shared";
import { type BuiltInTool, createBuiltInTools } from "../../built-in-tools";

const SOURCE = [
	"export function greet(name: string) {",
	"  return name;",
	"}",
	"greet('a'); // greet",
].join("\n");

describe("bms code-intel tools", () => {
	let tools: Map<string, BuiltInTool>;

	function tool(name: string): BuiltInTool {
		const found = tools.get(name);
		if (!found) throw new Error(`Tool "${name}" not found`);
		return found;
	}

	beforeEach(() => {
		const fs = new InMemoryFs();
		fs.writeFileSync("/home/user/proj/a.ts", SOURCE);
		fs.writeFileSync("/home/user/proj/b.py", "def greet():\n    pass\n");
		fs.writeFileSync("/home/user/proj/node_modules/dep/index.js", "function greet() {}\n");
		tools = createBuiltInTools(fs);
	});

	it("shares the host tools' parameter shape", () => {
		for (const name of ["bms_find_symbol", "bms_ast_query"]) {
			const params = tool(name).toolDefinition.function.parameters as {
				properties: Record<string, unknown>;
			};
			expect(Object.keys(params.properties)).toEqual(
				expect.arrayContaining(["path", "paths", "cwd", "max_results"]),
			);
		}
		const find = tool("bms_find_symbol").toolDefinition.function.parameters as {
			properties: Record<string, unknown>;
			required?: string[];
		};
		expect(find.required).toEqual(["symbol"]);
		expect(Object.keys(find.properties)).toEqual(
			expect.arrayContaining(["symbol", "kind", "case_insensitive", "prefix"]),
		);
	});

	it("finds definitions and references with VFS anchors", async () => {
		const out = (await tool("bms_find_symbol").execute({
			symbol: "greet",
			cwd: "/home/user/proj",
		})) as string;
		const lines = SOURCE.split("\n");
		expect(out).toBe(
			[
				`/home/user/proj/a.ts:1:${computeLineHash(lines[0] ?? "")}:definition:${lines[0]}`,
				`/home/user/proj/a.ts:4:${computeLineHash(lines[3] ?? "")}:reference:${lines[3]}`,
				`/home/user/proj/b.py:1:${computeLineHash("def greet():")}:definition:def greet():`,
				"",
				"3 matches (2 definitions, 1 reference) in 2 files (2 files searched)",
			].join("\n"),
		);
	});

	it("filters by kind and caps results", async () => {
		const defs = (await tool("bms_find_symbol").execute({
			symbol: "greet",
			kind: "definition",
			path: "/home/user/proj/a.ts",
		})) as string;
		expect(defs).toContain("1 match (1 definition, 0 references)");
		const capped = (await tool("bms_find_symbol").execute({
			symbol: "greet",
			max_results: 1,
		})) as string;
		expect(capped).toContain("results truncated");
	});

	it("validates input", async () => {
		const missing = (await tool("bms_find_symbol").execute({})) as string;
		expect(missing).toStartWith("Error");
		const badKind = (await tool("bms_find_symbol").execute({
			symbol: "x",
			kind: "both",
		})) as string;
		expect(badKind).toStartWith("Error");
	});

	it("runs presets and S-expression queries", async () => {
		const fns = (await tool("bms_ast_query").execute({
			query: "functions",
			cwd: "/home/user/proj",
		})) as string;
		expect(fns).toContain("/home/user/proj/a.ts:1:");
		expect(fns).toContain("/home/user/proj/b.py:1:");
		expect(fns).toContain("2 matches in 2 files");
		const calls = (await tool("bms_ast_query").execute({
			query: "(call_expression function: (identifier) @callee)",
			language: "typescript",
			cwd: "/home/user/proj",
		})) as string;
		expect(calls).toContain(":callee:greet('a'); // greet");
	});

	it("reports invalid queries", async () => {
		const out = (await tool("bms_ast_query").execute({
			query: "(call_expression @x",
			cwd: "/home/user/proj",
		})) as string;
		expect(out).toStartWith("Error: Invalid query:");
	});
});
