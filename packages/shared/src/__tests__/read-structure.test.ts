import { describe, expect, it } from "bun:test";
import {
	computeLineHash,
	extractSourceStructure,
	formatSourceStructure,
	MAX_SOURCE_STRUCTURE_INPUT_BYTES,
} from "../index";

describe("extractSourceStructure", () => {
	it("recognizes the supported top-level declaration matrix and excludes nested bodies", () => {
		const source = [
			"@sealed",
			"export declare abstract class Service {}",
			"export const answer = 42;",
			"declare let pending: boolean;",
			"var legacy = 1;",
			"export default async function fetcher() {",
			"  const nested = 1;",
			"}",
			"namespace Domain {",
			"  export const hidden = true;",
			"}",
			'declare module "external" {}',
			"export interface Shape {}",
			"export type Alias = string;",
			"export enum Kind { One }",
		].join("\r\n");

		expect(extractSourceStructure(source).map((symbol) => symbol.name)).toEqual([
			"Service",
			"answer",
			"pending",
			"legacy",
			"fetcher",
			"Domain",
			'"external"',
			"Shape",
			"Alias",
			"Kind",
		]);
		expect(formatSourceStructure(source)).toContain(`1:${computeLineHash("@sealed")}|Service`);
	});

	it("recognizes declarations despite syntax that defeats brace counting", () => {
		const source = [
			"// { export const fakeComment = 1; }",
			'const text = "{ export const fakeString = 1; }";',
			'const template = `} ${"{"} ${`nested ${"}"}`}`;',
			"const matcher = /{(?:not a declaration)}/;",
			"export const objectValue = { nested: { braces: true } };",
			"@sealed()",
			"export class Decorated {}",
			"export default function () {}",
			"export default class {}",
			"export default function namedDefault() {}",
			"export default class NamedDefault {}",
			"export { objectValue as renamed };",
		].join("\n");

		expect(extractSourceStructure(source).map((symbol) => symbol.name)).toEqual([
			"text",
			"template",
			"matcher",
			"objectValue",
			"Decorated",
			"namedDefault",
			"NamedDefault",
			"renamed",
		]);
	});

	it("parses TS and declaration-file syntax", () => {
		expect(
			extractSourceStructure(
				"export interface Shape {}\nexport type Id = string;",
				"types.d.ts",
			).map((symbol) => symbol.name),
		).toEqual(["Shape", "Id"]);
	});

	it("parses TSX and JSX syntax only for JSX-capable extensions", () => {
		const source = "export const view = <main>Hello</main>;\nexport const after = 1;";
		expect(extractSourceStructure(source, "component.tsx").map((symbol) => symbol.name)).toEqual([
			"view",
			"after",
		]);
		expect(extractSourceStructure(source, "component.jsx").map((symbol) => symbol.name)).toEqual([
			"view",
			"after",
		]);
		expect(() => extractSourceStructure(source, "component.ts")).toThrow(
			"could not parse source structure",
		);
	});

	it("extracts parser-backed Python, Go, and Rust top-level declarations", () => {
		expect(
			extractSourceStructure(
				[
					"@decorator",
					"class Service:",
					"    def nested(self): pass",
					"",
					"def greeting(name):",
					"    return name",
					"ANSWER = 42",
				].join("\n"),
				"service.py",
			).map((symbol) => symbol.name),
		).toEqual(["Service", "greeting", "ANSWER"]);
		expect(
			extractSourceStructure(
				[
					"package example",
					"",
					"type Service struct{}",
					"const Answer = 42",
					"var Pending bool",
					"func Greeting(name string) string { return name }",
				].join("\n"),
				"service.go",
			).map((symbol) => symbol.name),
		).toEqual(["Service", "Answer", "Pending", "Greeting"]);
		expect(
			extractSourceStructure(
				[
					"pub struct Service;",
					"pub const ANSWER: u32 = 42;",
					"pub fn greeting(name: &str) -> &str { name }",
					"mod hidden { pub fn nested() {} }",
				].join("\n"),
				"service.rs",
			).map((symbol) => symbol.name),
		).toEqual(["Service", "ANSWER", "greeting", "hidden"]);
	});

	it("extracts Go grouped var declarations", () => {
		expect(
			extractSourceStructure(
				["package example", "", "var (", "\tVisible int", "\tCount = 2", ")", ""].join("\n"),
				"grouped.go",
			).map((symbol) => symbol.name),
		).toEqual(["Visible", "Count"]);
	});

	it("extracts Rust implementation targets", () => {
		expect(
			extractSourceStructure(
				["struct Service;", "impl Service { fn nested() {} }", "impl Trait for Service {}"].join(
					"\n",
				),
				"service.rs",
			).map((symbol) => symbol.name),
		).toEqual(["Service", "Service", "Trait for Service"]);
	});

	it("uses parser-backed extractors for Kotlin, C, and C++ syntax beyond the scanner grammar", () => {
		expect(
			extractSourceStructure('@Deprecated("migration")\nclass Service {}', "service.kt").map(
				(symbol) => symbol.name,
			),
		).toEqual(["Service"]);
		expect(
			extractSourceStructure(
				"#define GREETING(name) name\nint greeting(void) { return 0; }",
				"service.c",
			).map((symbol) => symbol.name),
		).toEqual(["greeting"]);
		expect(
			extractSourceStructure(
				"#define GREETING(name) name\nint greeting() { return 0; }",
				"service.cpp",
			).map((symbol) => symbol.name),
		).toEqual(["greeting"]);
	});

	it("extracts the added language-family declaration outlines", () => {
		const cases: Array<[string, string, string[]]> = [
			[
				"Service.java",
				"public class Service {}\ninterface Worker {}\nenum State { READY }\nrecord Point(int x) {}",
				["Service", "Worker", "State", "Point"],
			],
			[
				"service.kt",
				"class Service {}\ninterface Worker {}\nfun greeting() {}\nval answer = 42\ntypealias Id = String",
				["Service", "Worker", "greeting", "answer", "Id"],
			],
			[
				"service.c",
				"struct Point { int x; };\nenum State { Ready };\nint greeting(void) { return 0; }",
				["Point", "State", "greeting"],
			],
			[
				"service.cpp",
				"class Service {};\nnamespace Domain {}\nint greeting() { return 0; }",
				["Service", "Domain", "greeting"],
			],
			[
				"Service.cs",
				"public class Service {}\npublic interface Worker {}\nnamespace Domain {}",
				["Service", "Worker", "Domain"],
			],
			[
				"service.rb",
				"class Service; end\nmodule Domain; end\ndef greeting; end\nANSWER = 42",
				["Service", "Domain", "greeting", "ANSWER"],
			],
			[
				"service.php",
				"<?php\nnamespace Domain;\nclass Service {}\nfunction greeting() {}\nconst ANSWER = 42;",
				["Domain", "Service", "greeting", "ANSWER"],
			],
			[
				"service.swift",
				"protocol Worker {}\nclass Service {}\nstruct Point {}\nfunc greeting() {}\ntypealias Id = String",
				["Worker", "Service", "Point", "greeting", "Id"],
			],
			[
				"service.lua",
				"function greeting() end\nlocal function helper() end\nlocal answer = 42",
				["greeting", "helper", "answer"],
			],
			["service.sh", "greeting() { :; }\nANSWER=42", ["greeting", "ANSWER"]],
		];
		for (const [path, source, names] of cases) {
			expect(extractSourceStructure(source, path).map((symbol) => symbol.name)).toEqual(names);
		}
	});

	it("extracts SQL schema declarations", () => {
		expect(
			extractSourceStructure(
				[
					"CREATE TABLE accounts (id integer);",
					"CREATE INDEX accounts_id_idx ON accounts (id);",
					"CREATE FUNCTION account_count() RETURNS integer AS 'SELECT 1' LANGUAGE sql;",
				].join("\n"),
				"schema.sql",
			).map((symbol) => symbol.name),
		).toEqual(["accounts", "accounts_id_idx", "account_count"]);
	});

	it("parses JavaScript module variants", () => {
		for (const path of ["module.js", "module.mjs", "module.cjs"]) {
			expect(
				extractSourceStructure(
					"export const visible = 1;\nexport { visible as renamed };",
					path,
				).map((symbol) => symbol.name),
			).toEqual(["visible", "renamed"]);
		}
	});

	it("parses JSX in JavaScript module variants", () => {
		for (const path of ["a.js", "a.mjs", "a.cjs"]) {
			const structure = extractSourceStructure("export const El = () => <div>hi</div>;", path);
			expect(structure.map((symbol) => symbol.name)).toEqual(["El"]);
			expect(structure[0]?.anchor.startsWith("1:")).toBe(true);
		}
		for (const path of ["a.ts", "a.d.ts", "a.d.mts", "a.d.cts"]) {
			expect(() => extractSourceStructure("export const El = () => <div>hi</div>;", path)).toThrow(
				"could not parse source structure",
			);
		}
	});

	it("covers Tree-sitter TypeScript declaration edge cases", () => {
		const source = [
			"@sealed",
			"class Local {}",
			"const enum Flags { A }",
			"declare function ambient(): void;",
			"export type { Foo as Bar };",
			"export const { a } = obj, kept = 1;",
			"export const [b] = list;",
			"export { foo };",
		].join("\n");

		expect(extractSourceStructure(source, "edge.ts")).toEqual([
			{ name: "Local", anchor: `1:${computeLineHash("@sealed")}` },
			{ name: "Flags", anchor: `3:${computeLineHash("const enum Flags { A }")}` },
			{ name: "ambient", anchor: `4:${computeLineHash("declare function ambient(): void;")}` },
			{ name: "Bar", anchor: `5:${computeLineHash("export type { Foo as Bar };")}` },
			{ name: "kept", anchor: `6:${computeLineHash("export const { a } = obj, kept = 1;")}` },
			{ name: "foo", anchor: `8:${computeLineHash("export { foo };")}` },
		]);
	});

	it("names generator, abstract, overload, and global declarations", () => {
		expect(
			extractSourceStructure(
				[
					"function* generate() {}",
					"abstract class Base {}",
					"export function over(value: string): void;",
					"export function over(value: unknown) {}",
					"declare global {}",
					'export * as ns from "mod";',
					"export default value;",
				].join("\n"),
				"edge.ts",
			).map((symbol) => symbol.name),
		).toEqual(["generate", "Base", "over", "over", "global"]);
	});

	it("rejects malformed supported source", () => {
		expect(() => extractSourceStructure("export const = ;", "broken.ts")).toThrow(
			"could not parse source structure",
		);
	});

	it("parses TypeScript 5.0 type-only star re-exports in barrels", () => {
		for (const path of ["index.ts", "index.d.ts"]) {
			expect(
				extractSourceStructure('export type * from "./m";\nexport const visible = 1;', path).map(
					(symbol) => symbol.name,
				),
			).toEqual(["visible"]);
			expect(
				extractSourceStructure(
					'export type * as ns from "./m";\nexport interface Shape {}',
					path,
				).map((symbol) => symbol.name),
			).toEqual(["Shape"]);
		}
	});

	it("still rejects malformed star re-exports", () => {
		for (const source of [
			"export type * from;",
			"export type *;",
			'export bogus * from "./m";',
			'export type * from "./m";\nexport const = ;',
		]) {
			expect(() => extractSourceStructure(source, "index.ts")).toThrow(
				"could not parse source structure",
			);
		}
	});

	it("unquotes string-literal export specifier names", () => {
		expect(
			extractSourceStructure('const a = 1;\nexport { a as "b-c" };', "names.ts").map(
				(symbol) => symbol.name,
			),
		).toEqual(["a", "b-c"]);
	});

	it("anchors each symbol at its AST declaration rather than leading trivia", () => {
		const source = [
			"// module banner",
			"",
			"/** describes alpha */",
			"export const alpha = 1, beta = 2;",
		].join("\n");

		expect(extractSourceStructure(source, "sample.ts")).toEqual([
			{ name: "alpha", anchor: `4:${computeLineHash("export const alpha = 1, beta = 2;")}` },
			{ name: "beta", anchor: `4:${computeLineHash("export const alpha = 1, beta = 2;")}` },
		]);
	});

	it("bounds formatted output and marks truncation", () => {
		const source = Array.from(
			{ length: 400 },
			(_, index) => `export const item${index} = ${index};`,
		).join("\n");
		const result = formatSourceStructure(source, "structure.ts", 250);
		expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(250);
		expect(result).toContain("[truncated;");
	});
});

describe("source structure registry", () => {
	it("returns exactly empty output for unregistered and extensionless paths", () => {
		for (const path of ["README", "sample.txt"]) {
			expect(extractSourceStructure("export const accidental = 1;", path)).toEqual([]);
			expect(formatSourceStructure("export const accidental = 1;", path)).toBe("");
		}
	});

	it("normalizes line endings before hashing physical source lines", () => {
		const lf = "export const café = '☕';\n";
		const crlf = lf.replace(/\n/g, "\r\n");
		expect(formatSourceStructure(crlf, "sample.ts")).toBe(formatSourceStructure(lf, "sample.ts"));
	});

	it("rejects input above the shared pre-parse byte limit", () => {
		const source = "a".repeat(MAX_SOURCE_STRUCTURE_INPUT_BYTES + 1);
		expect(() => formatSourceStructure(source, "sample.ts")).toThrow(
			"source file exceeds read_structure input limit",
		);
	});
});
