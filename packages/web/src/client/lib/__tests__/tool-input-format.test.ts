import { describe, expect, it } from "bun:test";
import { formatToolInput, previewToolInput } from "../tool-input-format";

describe("formatToolInput", () => {
	it("highlights query SQL as sql (#463)", () => {
		expect(formatToolInput("query", { sql: "SELECT 1" }).fields).toEqual([
			{ key: "sql", kind: "code", value: "SELECT 1", lang: "sql" },
		]);
	});

	it("highlights shell commands in each shell's language (#534)", () => {
		const cases: [string, string][] = [
			["bash", "bash"],
			["boundless_bash", "bash"],
			["bms_bash", "bash"],
			["boundless_pwsh", "powershell"],
			["boundless_cmd", "bat"],
		];
		for (const [name, lang] of cases) {
			expect(formatToolInput(name, { command: "ls -la" }).fields[0]).toEqual({
				key: "command",
				kind: "code",
				value: "ls -la",
				lang,
			});
		}
	});

	it("highlights written content by the target file's extension", () => {
		const fields = formatToolInput("boundless_write", {
			file_path: "src/a.ts",
			content: "const x = 1;\n",
		}).fields;
		expect(fields).toEqual([
			{ key: "file_path", kind: "scalar", value: "src/a.ts", tone: "string" },
			{ key: "content", kind: "code", value: "const x = 1;\n", lang: "ts" },
		]);
	});

	it("renders scalars inline, multi-line strings as text, and objects as JSON code", () => {
		const fields = formatToolInput("memory", {
			action: "store",
			value: "line one\nline two",
			weight: 2,
			pinned: false,
			context: null,
			edits: [{ start: "1:aaaa" }],
		}).fields;
		expect(fields).toEqual([
			{ key: "action", kind: "scalar", value: "store", tone: "string" },
			{ key: "value", kind: "text", value: "line one\nline two" },
			{ key: "weight", kind: "scalar", value: "2", tone: "number" },
			{ key: "pinned", kind: "scalar", value: "false", tone: "boolean" },
			{ key: "context", kind: "scalar", value: "null", tone: "null" },
			{
				key: "edits",
				kind: "code",
				value: JSON.stringify([{ start: "1:aaaa" }], null, 2),
				lang: "json",
			},
		]);
	});

	it("keeps sql on a non-query tool as a plain field", () => {
		expect(formatToolInput("other", { sql: "SELECT 1" }).fields[0]).toEqual({
			key: "sql",
			kind: "scalar",
			value: "SELECT 1",
			tone: "string",
		});
	});

	it("falls back to raw text for non-object inputs", () => {
		expect(formatToolInput("x", "hello")).toEqual({ fields: [], raw: "hello" });
		expect(formatToolInput("x", [1, 2])).toEqual({ fields: [], raw: "[\n  1,\n  2\n]" });
		expect(formatToolInput("x", undefined)).toEqual({ fields: [], raw: null });
		expect(formatToolInput("x", {})).toEqual({ fields: [], raw: null });
	});
});

describe("previewToolInput", () => {
	it("previews the identifying argument like the TUI", () => {
		expect(previewToolInput("query", { sql: "SELECT *\n  FROM t" })).toBe("SELECT * FROM t");
		expect(previewToolInput("boundless_bash", { command: "ls", timeout: 5 })).toBe("ls");
		expect(previewToolInput("boundless_read", { file_path: "a/b.ts", offset: 3 })).toBe("a/b.ts");
		expect(previewToolInput("boundless_search", { pattern: "foo" })).toBe("foo");
	});

	it("falls back to key=value pairs and clips long previews", () => {
		expect(previewToolInput("memory", { action: "search", depth: 2 })).toBe(
			"action=search depth=2",
		);
		const long = previewToolInput("query", { sql: `SELECT ${"x, ".repeat(60)}y` });
		expect(long.length).toBe(78);
		expect(long.endsWith("…")).toBe(true);
	});
});
