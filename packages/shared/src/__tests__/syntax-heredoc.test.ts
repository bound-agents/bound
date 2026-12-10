import { beforeAll, describe, expect, test } from "bun:test";
import type { ThemedToken } from "shiki";
import {
	getHighlighter,
	heredocTransformer,
	highlightToHtml,
	highlightToTokens,
	SYNTAX_THEME,
} from "../syntax";

// Heredoc bodies and PowerShell here-strings are literal data: their lines must
// tokenize as strings, never as comments (`## What happened`, `#170`), keywords
// (`for`) or numbers. Unquoted heredoc bodies still highlight `$var` / `$(…)`.

interface Style {
	color?: string;
	fontStyle?: number;
}

const ITALIC = 1;

let style: Record<"body" | "variable" | "comment" | "keyword" | "number", Style>;
let psStyle: Record<"string" | "comment" | "keyword" | "number", Style>;

function first(code: string, lang: string, line: number, content: string): Style {
	const tokens = highlightToTokens(code, lang)[line] ?? [];
	const tok =
		tokens.find((t) => t.content.trim() === content) ??
		tokens.find((t) => t.content.includes(content));
	if (!tok) throw new Error(`no ${JSON.stringify(content)} token in ${JSON.stringify(code)}`);
	return { color: tok.color, fontStyle: tok.fontStyle };
}

beforeAll(async () => {
	await getHighlighter();
	style = {
		body: first("cat <<'X'\nbody\nX", "bash", 1, "body"),
		variable: first('echo "$v"', "bash", 0, "$v"),
		comment: first("# note", "bash", 0, "# note"),
		keyword: first("for x in y; do :; done", "bash", 0, "for"),
		number: first("exit 3", "bash", 0, "3"),
	};
	psStyle = {
		string: first("$a = @'\nbody\n'@", "powershell", 1, "body"),
		comment: first("# note", "powershell", 0, "note"),
		keyword: first("foreach ($x in $y) { }", "powershell", 0, "foreach"),
		number: first("$a = 12", "powershell", 0, "12"),
	};
});

const text = (row: readonly ThemedToken[]) => row.map((t) => t.content).join("");

/** Every token on `row` renders as heredoc string (or expansion, when allowed). */
function expectStringRow(row: readonly ThemedToken[], allowExpansions = false) {
	expect(row.length).toBeGreaterThan(0);
	for (const tok of row) {
		const isExpansion = allowExpansions && tok.content.startsWith("$");
		const want = isExpansion ? style.variable : style.body;
		expect({ content: tok.content, color: tok.color }).toEqual({
			content: tok.content,
			color: want.color,
		});
		expect((tok.fontStyle ?? 0) & ITALIC).toBe(0);
		if (!isExpansion) {
			expect(tok.color).not.toBe(style.comment.color);
			expect(tok.color).not.toBe(style.keyword.color);
			expect(tok.color).not.toBe(style.number.color);
		}
	}
}

describe("bash heredoc bodies highlight as strings", () => {
	test("reference styles are distinct (the assertions below mean something)", () => {
		expect(style.body.color).toBeDefined();
		expect(style.body.color).not.toBe(style.comment.color);
		expect(style.body.color).not.toBe(style.keyword.color);
		expect(style.body.color).not.toBe(style.number.color);
	});

	test("the reported release-gate command", () => {
		const cmd = [
			"cat > /tmp/rel-gate.md <<'EOF'",
			"## What happened",
			"",
			"v0.0.293 was tagged on a red commit (the #170 check) and shipped.",
			"Gate the tag for the release: 12 jobs, 3 platforms.",
			"EOF",
			'github-bound issue_write --method create --title "Release gate" --body "$(cat /tmp/rel-gate.md)"',
		].join("\n");
		const rows = highlightToTokens(cmd, "bash");
		expect(rows.map(text)).toEqual(cmd.split("\n"));
		expectStringRow(rows[1]);
		expect(rows[2]).toEqual([]);
		expectStringRow(rows[3]);
		expectStringRow(rows[4]);
		// The delimiter ends the body: the next line is code again.
		const after = rows[6];
		expect(after[0].content).toBe("github-bound");
		expect(after[0].color).not.toBe(style.body.color);
	});

	test('double-quoted delimiter (<<"EOF") is fully literal', () => {
		const rows = highlightToTokens('cat <<"EOF"\n# x for 12 $HOME\nEOF\necho done', "bash");
		expectStringRow(rows[1]);
		expect(rows[3][0].content).toBe("echo");
	});

	test("unquoted delimiter keeps $var and $(…) expansions", () => {
		const rows = highlightToTokens("cat <<EOF\n# for 12 $HOME and ${USER} at $(date)\nEOF", "bash");
		expectStringRow(rows[1], true);
		expect(rows[1].some((t) => t.content === "$HOME")).toBe(true);
	});

	test("<<- strips leading tabs from the delimiter", () => {
		const rows = highlightToTokens("cat <<-EOF\n\t# for 12\n\tEOF\necho done", "bash");
		expectStringRow(rows[1]);
		expect(rows[3][0].content).toBe("echo");
	});

	test("two heredocs opened on one line, including a `;`-glued delimiter", () => {
		for (const cmd of [
			"cat <<A; cat <<'B'\n# a for 1\nA\n# b for 2\nB\necho ok",
			"paste /dev/fd/3 - 3<<A <<B\n# a for 1\nA\n# b for 2\nB\necho ok",
		]) {
			const rows = highlightToTokens(cmd, "bash");
			expect(rows.map(text)).toEqual(cmd.split("\n"));
			expectStringRow(rows[1], true);
			expectStringRow(rows[3]);
			expect(rows[5][0].content).toBe("echo");
			expect(rows[5][0].color).not.toBe(style.body.color);
		}
	});

	test("two heredocs in separate commands", () => {
		const rows = highlightToTokens(
			"cat <<A >a.md\n# a for 1\nA\ncat <<'B' >b.md\n# b for 2\nB\necho ok",
			"bash",
		);
		expectStringRow(rows[1], true);
		expectStringRow(rows[4]);
		expect(rows[6][0].content).toBe("echo");
	});

	test("quoted `<<` and `<<<` here-strings are not heredocs", () => {
		const rows = highlightToTokens('echo "a <<EOF"\ncat <<<word\n# for 12', "bash");
		expect(rows[2][0].color).toBe(style.comment.color);
	});

	test("token offsets stay consistent with the source", () => {
		const cmd = "cat <<A; cat <<B\r\none $x\r\nA\r\ntwo\r\nB\r\necho ok";
		const rows = highlightToTokens(cmd, "bash");
		for (const row of rows) {
			for (const tok of row)
				expect(cmd.slice(tok.offset, tok.offset + tok.content.length)).toBe(tok.content);
		}
	});

	test("HTML output (web UI) carries the same body styling", async () => {
		const html = await highlightToHtml("cat <<A; cat <<B\n# a\nA\n# b for 12\nB", "bash");
		expect(html).toContain(`<span style="color:${style.body.color}"># b for 12</span>`);
		expect(html).not.toContain("font-style:italic");
	});

	test("the transformer is a no-op for other languages", async () => {
		const h = await getHighlighter();
		const plain = h.codeToHtml("# x", { lang: "python", theme: SYNTAX_THEME });
		const withT = h.codeToHtml("# x", {
			lang: "python",
			theme: SYNTAX_THEME,
			transformers: [heredocTransformer()],
		});
		expect(withT).toBe(plain);
	});
});

describe("arithmetic left shifts are operators, not heredoc openers (#570)", () => {
	let operator: Style;
	let plain: ThemedToken[][];
	beforeAll(() => {
		operator = first("(( a + 1 ))", "bash", 0, "+");
		plain = highlightToTokens("echo next\nfor x in y; do :; done", "bash");
	});

	const colors = (row: readonly ThemedToken[]) => row.map((t) => [t.content, t.color]);

	for (const cmd of [
		"echo $((1<<2)) done",
		"(( x << 3 )); echo hi",
		"echo $(( a << b ))",
		"y=$(( (x+1) <<= 2 ))",
		"let 'x=1' && echo $((1<<2)) $((4<<1))",
	]) {
		test(JSON.stringify(cmd), () => {
			const code = `${cmd}\necho next\nfor x in y; do :; done`;
			const rows = highlightToTokens(code, "bash");
			expect(rows.map(text)).toEqual(code.split("\n"));
			const shifts = rows[0].filter((t) => t.content === "<<");
			expect(shifts.length).toBe(cmd.split("<<").length - 1);
			for (const tok of shifts) expect(tok.color).toBe(operator.color);
			// Text after the shift on the same line keeps the grammar's code colours:
			// the same as the line with the shift erased.
			const erased = highlightToTokens(cmd.replaceAll("<<", "  "), "bash")[0];
			const codeColors = (row: readonly ThemedToken[]) =>
				row.filter((t) => t.content.trim() !== "" && t.content !== "<<").map((t) => t.color);
			expect(codeColors(rows[0])).toEqual(codeColors(erased));
			// Later lines keep normal bash highlighting.
			expect(colors(rows[1])).toEqual(colors(plain[0]));
			expect(colors(rows[2])).toEqual(colors(plain[1]));
		});
	}

	test("a real heredoc inside $(…) still opens", () => {
		const rows = highlightToTokens("x=$(cat <<EOF\n# for 12\nEOF\n)\necho next", "bash");
		expectStringRow(rows[1]);
		expect(colors(rows[4])).toEqual(colors(plain[0]));
	});

	test("HTML output (web UI) keeps the following line as code", async () => {
		const html = await highlightToHtml("echo $((1<<2))\nfor x in y; do :; done", "bash");
		expect(html).toContain(`<span style="color:${operator.color}">&#x3C;&#x3C;</span>`);
		expect(html).toContain(`<span style="color:${style.keyword.color}">for</span>`);
	});
});

describe("PowerShell here-strings highlight as strings", () => {
	test("@' … '@ and @\" … \"@ bodies", () => {
		const cmd = [
			"$body = @'",
			"## What happened for 12",
			"'@",
			'$x = @"',
			"# for $name 3",
			'"@',
			"Write-Output $body",
		].join("\n");
		const rows = highlightToTokens(cmd, "powershell");
		for (const tok of [...rows[1], ...rows[4]]) {
			if (tok.content.startsWith("$")) continue;
			expect(tok.color).toBe(psStyle.string.color);
			expect(tok.color).not.toBe(psStyle.comment.color);
			expect(tok.color).not.toBe(psStyle.keyword.color);
			expect(tok.color).not.toBe(psStyle.number.color);
			expect((tok.fontStyle ?? 0) & ITALIC).toBe(0);
		}
		expect(rows[4].some((t) => t.content === "$name")).toBe(true);
	});
});
