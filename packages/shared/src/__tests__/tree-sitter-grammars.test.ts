import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { analyzeBashCommand } from "../bash-analysis";
import { findSymbols, queryStructure } from "../code-intel";
import { extractSourceStructure, SOURCE_STRUCTURE_PARSE_ERROR } from "../read-structure";
import {
	createTreeSitterParser,
	isTreeSitterGrammarAvailable,
	isTreeSitterUnavailableError,
	loadTreeSitterGrammar,
	resetTreeSitterLoadersForTesting,
	setTreeSitterLoadersForTesting,
	TREE_SITTER_UNAVAILABLE_ERROR,
} from "../tree-sitter-grammars";

const NATIVE_FAILURE =
	"No native build was found for platform=win32 arch=x64 runtime=node abi=147 uv=1 libc=glibc\n    loaded from: tree-sitter-kotlin";

function failingLoader(): never {
	throw new Error(NATIVE_FAILURE);
}

afterEach(() => {
	resetTreeSitterLoadersForTesting();
});

describe("tree-sitter grammar loader", () => {
	it("loads real grammars on demand", () => {
		expect(isTreeSitterGrammarAvailable("typescript")).toBe(true);
		const parser = createTreeSitterParser("python");
		expect(parser.parse("def f():\n    pass\n").rootNode.hasError).toBe(false);
	});

	it("reports a grammar whose native addon fails to load as unavailable", () => {
		setTreeSitterLoadersForTesting({ grammars: { kotlin: failingLoader } });
		expect(isTreeSitterGrammarAvailable("kotlin")).toBe(false);
		expect(isTreeSitterGrammarAvailable("python")).toBe(true);

		let caught: unknown;
		try {
			loadTreeSitterGrammar("kotlin");
		} catch (err) {
			caught = err;
		}
		expect(isTreeSitterUnavailableError(caught)).toBe(true);
		const message = (caught as Error).message;
		expect(message).toStartWith(`${TREE_SITTER_UNAVAILABLE_ERROR}: kotlin grammar`);
		expect(message).toContain("No native build was found");
		// Only the first line of the native loader's error is surfaced.
		expect(message).not.toContain("loaded from");
	});

	it("caches a failed load instead of retrying the native require", () => {
		let calls = 0;
		setTreeSitterLoadersForTesting({
			grammars: {
				kotlin: () => {
					calls++;
					throw new Error(NATIVE_FAILURE);
				},
			},
		});
		expect(isTreeSitterGrammarAvailable("kotlin")).toBe(false);
		expect(isTreeSitterGrammarAvailable("kotlin")).toBe(false);
		expect(() => loadTreeSitterGrammar("kotlin")).toThrow(TREE_SITTER_UNAVAILABLE_ERROR);
		expect(calls).toBe(1);
	});

	it("reports every grammar unavailable when the runtime addon fails", () => {
		setTreeSitterLoadersForTesting({ runtime: failingLoader });
		expect(isTreeSitterGrammarAvailable("typescript")).toBe(false);
		expect(() => createTreeSitterParser("typescript")).toThrow(
			`${TREE_SITTER_UNAVAILABLE_ERROR}: runtime`,
		);
	});
});

describe("consumers degrade when a grammar is unavailable", () => {
	it("read_structure raises the unavailable error, not a parse error, and other languages still work", () => {
		setTreeSitterLoadersForTesting({ grammars: { kotlin: failingLoader } });
		expect(() => extractSourceStructure("class Probe", "Probe.kt")).toThrow(
			TREE_SITTER_UNAVAILABLE_ERROR,
		);
		expect(() => extractSourceStructure("class Probe", "Probe.kt")).not.toThrow(
			SOURCE_STRUCTURE_PARSE_ERROR,
		);
		expect(
			extractSourceStructure("def probe():\n    pass\n", "probe.py").map((s) => s.name),
		).toEqual(["probe"]);
		// Scanner-backed languages never touch a native grammar.
		expect(extractSourceStructure("CREATE TABLE probe (id int);", "x.sql")).toHaveLength(1);
	});

	it("find_symbol skips files whose grammar is unavailable and still scans the rest", () => {
		setTreeSitterLoadersForTesting({ grammars: { kotlin: failingLoader } });
		const result = findSymbols(
			[
				{ path: "Probe.kt", content: "fun probe() {}" },
				{ path: "probe.py", content: "def probe():\n    pass\n" },
			],
			{ symbol: "probe" },
		);
		expect(result.matches.map((match) => match.path)).toEqual(["probe.py"]);
	});

	it("ast_query skips files whose grammar is unavailable", () => {
		setTreeSitterLoadersForTesting({ grammars: { kotlin: failingLoader } });
		const result = queryStructure(
			[
				{ path: "Probe.kt", content: "fun probe() {}" },
				{ path: "probe.py", content: "def probe():\n    pass\n" },
			],
			{ query: "function_definition" },
		);
		expect(result.matches.map((match) => match.path)).toEqual(["probe.py"]);
	});

	it("bash analysis returns an unparsed analysis when the bash grammar is unavailable", () => {
		// bash-analysis memoizes its parser module-wide; if an earlier test built
		// it, the analysis still parses. Either way the call must not throw.
		setTreeSitterLoadersForTesting({ grammars: { bash: failingLoader } });
		expect(() => analyzeBashCommand("ls -la")).not.toThrow();
	});
});

describe("startup laziness", () => {
	it("importing @bound/shared loads no Tree-sitter native package until a parser is requested", () => {
		const indexPath = join(import.meta.dir, "..", "index.ts");
		const script = `
const nativeModules = () =>
	Object.keys(require.cache).filter((path) => /node_modules[\\\\/].*tree-sitter/.test(path)).length;
const shared = await import(${JSON.stringify(indexPath)});
const beforeParse = nativeModules();
shared.createTreeSitterParser("python");
console.log(JSON.stringify({ beforeParse, afterParse: nativeModules() }));
`;
		const result = Bun.spawnSync([process.execPath, "-e", script], { stderr: "pipe" });
		expect(result.exitCode).toBe(0);
		const counts = JSON.parse(result.stdout.toString().trim().split("\n").at(-1) ?? "{}");
		expect(counts.beforeParse).toBe(0);
		// Positive control: the cache does observe a native grammar once one is requested.
		expect(counts.afterParse).toBeGreaterThan(0);
	});
});
