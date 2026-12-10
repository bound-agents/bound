import { beforeAll, describe, expect, it } from "bun:test";
import { prewarmHighlighter } from "@bound/shared";
import { render } from "ink-testing-library";
import React from "react";
import {
	HighlightedWrappedLine,
	highlightCodeLines,
	highlightLineToRows,
	wrapTokenRow,
} from "../tui/components/HighlightedCode";
import { wrapLineAtWidth } from "../tui/util/wrap";

// #239: syntax highlighting broke on word wrap because long lines were either
// pre-wrapped as plain text and highlighted per-fragment (grammar restarts
// mid-line) or handed to Ink whole (Ink splits the styled spans arbitrarily).
// The fix tokenizes the WHOLE logical line once and slices the token row at
// the width budget. These tests pin that slicing contract.

beforeAll(async () => {
	await prewarmHighlighter();
});

describe("wrapTokenRow (#239)", () => {
	const tok = (content: string, color?: string) => ({ content, offset: 0, color });

	it("returns one row when the content fits", () => {
		const rows = wrapTokenRow([tok("const x = 1;", "#f00")], 40);
		expect(rows.length).toBe(1);
		expect(rows[0].map((t) => t.content).join("")).toBe("const x = 1;");
	});

	it("slices a single long token across rows, preserving its style", () => {
		const rows = wrapTokenRow([tok("a".repeat(25), "#0f0")], 10);
		expect(rows.length).toBe(3);
		expect(rows.map((r) => r.map((t) => t.content).join(""))).toEqual([
			"a".repeat(10),
			"a".repeat(10),
			"a".repeat(5),
		]);
		for (const row of rows) {
			for (const t of row) expect(t.color).toBe("#0f0");
		}
	});

	it("splits at a token boundary without losing either side's style", () => {
		const rows = wrapTokenRow([tok("abcdef", "#111"), tok("ghijkl", "#222")], 8);
		expect(rows.length).toBe(2);
		expect(rows[0].map((t) => t.content).join("")).toBe("abcdefgh");
		expect(rows[1].map((t) => t.content).join("")).toBe("ijkl");
		// The split token keeps its color on both fragments.
		expect(rows[0][1].color).toBe("#222");
		expect(rows[1][0].color).toBe("#222");
	});

	it("concatenation of rows equals the input content", () => {
		const tokens = [tok("function "), tok("greet", "#ff0"), tok("(name) { return name; }")];
		const rows = wrapTokenRow(tokens, 7);
		const rejoined = rows.map((r) => r.map((t) => t.content).join("")).join("");
		expect(rejoined).toBe("function greet(name) { return name; }");
	});

	it("does not split surrogate pairs", () => {
		const rows = wrapTokenRow([tok("😀😀😀😀😀")], 2);
		for (const row of rows) {
			const text = row.map((t) => t.content).join("");
			// Every emoji survives intact — no lone surrogates.
			expect([...text].every((c) => c === "😀")).toBe(true);
		}
	});

	it("width <= 0 returns the row unsliced", () => {
		const rows = wrapTokenRow([tok("abc")], 0);
		expect(rows.length).toBe(1);
	});
});

describe("highlightLineToRows row-count parity (#239)", () => {
	// InspectorView runs scroll math on physical rows. The token slicer must
	// produce the same row count as the plain-text wrapper for identical
	// content, or scroll offsets drift from what's rendered.
	it("matches wrapLineAtWidth's row count for code lines", () => {
		const lines = [
			"const veryLongVariableName = someFunction(argumentOne, argumentTwo, argumentThree);",
			"x",
			"",
			`return ${"a + ".repeat(30)}0;`,
		];
		for (const line of lines) {
			for (const width of [10, 24, 37, 80]) {
				const plain = wrapLineAtWidth(line, width).length;
				const tokens = highlightLineToRows(line, "javascript", width).length;
				expect(tokens).toBe(plain);
			}
		}
	});
});

describe("HighlightedWrappedLine (#239)", () => {
	it("keeps the prefix on the first row and indents continuations", () => {
		const { lastFrame } = render(
			React.createElement(HighlightedWrappedLine, {
				line: `const value = "${"x".repeat(40)}";`,
				lang: "javascript",
				width: 20,
				firstPrefix: React.createElement(React.Fragment, null, "+ "),
				contIndent: "  ",
			}),
		);
		const frame = lastFrame() ?? "";
		const rows = frame.split("\n");
		expect(rows.length).toBeGreaterThan(1);
		expect(rows[0].startsWith("+ ")).toBe(true);
		for (const row of rows.slice(1)) {
			expect(row.startsWith("  ")).toBe(true);
			expect(row.startsWith("+ ")).toBe(false);
		}
		// No visual row exceeds prefix + width.
		for (const row of rows) {
			expect(row.length).toBeLessThanOrEqual(2 + 20);
		}
	});

	it("renders single-Text (legacy) when width is undefined", () => {
		const { lastFrame } = render(
			React.createElement(HighlightedWrappedLine, {
				line: "const x = 1;",
				lang: "javascript",
			}),
		);
		expect(lastFrame()).toContain("const x = 1;");
	});
});

describe("highlightCodeLines (heredoc bodies in shell cards)", () => {
	// The shell result card renders a command line by line. Highlighting each
	// line alone restarts the grammar, so heredoc bodies came out as comments,
	// keywords and numbers. The card now tokenizes the whole command once.
	const cmd = [
		"cat > /tmp/rel-gate.md <<'EOF'",
		"## What happened",
		"the #170 check) for the release: 12 jobs, 3 hosts",
		"EOF",
		'github-bound issue_write --body "$(cat /tmp/rel-gate.md)"',
	].join("\n");

	it("styles body lines like the heredoc string, unlike per-line highlighting", () => {
		const rows = highlightCodeLines(cmd, "bash");
		expect(rows.map((r) => r.map((t) => t.content).join(""))).toEqual(cmd.split("\n"));
		const bodyColor = rows[1][0].color;
		for (const row of [rows[1], rows[2]]) {
			for (const tok of row) {
				expect(tok.color).toBe(bodyColor);
				expect((tok.fontStyle ?? 0) & 1).toBe(0);
			}
		}
		// Per-line highlighting (the old path) renders line 1 as an italic comment.
		const isolated = highlightLineToRows(cmd.split("\n")[1], "bash", 200)[0];
		expect(isolated[0].color).not.toBe(bodyColor);
	});

	it("HighlightedWrappedLine renders pre-tokenized rows verbatim", () => {
		const rows = highlightCodeLines(cmd, "bash");
		const { lastFrame } = render(
			<HighlightedWrappedLine line="ignored" tokens={rows[2]} lang="bash" width={200} />,
		);
		expect(lastFrame()).toContain("the #170 check) for the release");
		expect(lastFrame()).not.toContain("ignored");
	});
});
