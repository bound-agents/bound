import { describe, expect, it } from "bun:test";
import {
	parseProcessTable,
	parseReadResult,
	parseTsvTable,
	summarizeEditInput,
	tableForToolResult,
	unifiedDiffStats,
} from "../../lib/tool-result-renderers";

// #630: structured projections for edit inputs, read bodies, and tables.

describe("summarizeEditInput", () => {
	it("summarizes hashline hunks with +N / -M stats and the file language", () => {
		const s = summarizeEditInput("boundless_edit", {
			file_path: "src/app.ts",
			edits: [
				{ start: "10:ab12", end: "12:cd34", content: "const a = 1;\nconst b = 2;" },
				{ start: "40:ef56", end: "40:ef56", content: "" },
			],
		});
		expect(s?.path).toBe("src/app.ts");
		expect(s?.lang).toBe("ts");
		expect(s?.hunks).toHaveLength(2);
		expect(s?.hunks[0]).toMatchObject({ startLine: 10, endLine: 12, removed: 3, added: 2 });
		expect(s?.added).toBe(2);
		expect(s?.removed).toBe(4);
	});

	it("accepts a JSON-string edits array (bms_edit)", () => {
		const s = summarizeEditInput("bms_edit", {
			path: "/home/user/x.py",
			edits: JSON.stringify([{ start: "1:aaaa", end: "1:aaaa", content: "print(1)\n" }]),
		});
		expect(s?.lang).toBe("py");
		expect(s?.added).toBe(1);
	});

	it("falls back to null for malformed inputs and non-edit tools", () => {
		expect(summarizeEditInput("boundless_edit", { edits: "not json" })).toBeNull();
		expect(
			summarizeEditInput("boundless_edit", { edits: [{ start: "x", content: "" }] }),
		).toBeNull();
		expect(summarizeEditInput("boundless_edit", { edits: [] })).toBeNull();
		expect(summarizeEditInput("boundless_read", { edits: [] })).toBeNull();
		expect(summarizeEditInput("boundless_edit", "raw")).toBeNull();
	});

	it("counts unified diff stats", () => {
		const diff = "--- a/x\n+++ b/x\n@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d";
		expect(unifiedDiffStats(diff)).toEqual({ added: 2, removed: 1 });
		expect(unifiedDiffStats("Edited x: applied 1 edit")).toBeNull();
	});
});

describe("parseReadResult", () => {
	it("splits a hashline body into a numbered section with the path language", () => {
		const text = "5:ab12|const x = 1;\n6:cd34|export { x };";
		const sections = parseReadResult(text, "lib/x.ts");
		expect(sections).toEqual([
			{
				path: "lib/x.ts",
				lang: "ts",
				startLine: 5,
				lines: ["const x = 1;", "export { x };"],
				notes: [],
			},
		]);
	});

	it("keeps multi-path headers and notes", () => {
		const text = "=== a.py ===\n1:aaaa|x = 1\n=== b.md ===\n1:bbbb|# T\n[truncated]";
		const sections = parseReadResult(text, null);
		expect(sections?.map((s) => s.path)).toEqual(["a.py", "b.md"]);
		expect(sections?.[1].notes).toEqual(["[truncated]"]);
	});

	it("rejects bodies without hashlines or with gaps", () => {
		expect(parseReadResult("plain text", null)).toBeNull();
		expect(parseReadResult("1:aaaa|a\n3:bbbb|c", null)).toBeNull();
	});
});

describe("tables", () => {
	it("parses query TSV output with numeric alignment and truncation note", () => {
		const t = parseTsvTable("id\tname\tn\n1\talpha\t10\n2\tbeta\t\n[output truncated at 1MB]\n");
		expect(t?.columns).toEqual(["id", "name", "n"]);
		expect(t?.rows).toHaveLength(2);
		expect(t?.numeric).toEqual([0, 2]);
		expect(t?.note).toBe("[output truncated at 1MB]");
	});

	it("rejects non-TSV and ragged output", () => {
		expect(parseTsvTable("Error: no such table")).toBeNull();
		expect(parseTsvTable("a\tb\n1")).toBeNull();
	});

	it("parses boundless_processes list JSON", () => {
		const t = parseProcessTable(
			JSON.stringify({
				total: 2,
				truncated: false,
				processes: [
					{
						pid: 300,
						elapsed: "00:05",
						command: "sleep",
						args: "sleep 30",
						is_session_descendant: true,
					},
					{ pid: 41, elapsed: "1-02:00:00", command: "launchd", args: "" },
				],
			}),
		);
		expect(t?.columns).toEqual(["PID", "ELAPSED", "COMMAND"]);
		expect(t?.rows[0]).toEqual(["300", "00:05", "◆ sleep 30"]);
		expect(t?.rows[1][2]).toBe("launchd");
		expect(t?.note).toBe("2 processes · 1 session-owned");
		expect(parseProcessTable("Sent SIGTERM to pid 300 (sleep).")).toBeNull();
	});

	it("routes by tool name", () => {
		expect(tableForToolResult("query", "a\tb\n1\t2")?.rows).toHaveLength(1);
		expect(tableForToolResult("boundless_bash", "a\tb\n1\t2")).toBeNull();
	});
});
