import { describe, expect, it } from "bun:test";
import {
	capToolResultContent,
	clipToolResultSourceLines,
	MAX_TOOL_RESULT_BYTES,
} from "@bound/shared/strings";
import createDOMPurify from "dompurify";
import { JSDOM } from "jsdom";
import {
	fenceCaseSource,
	toolResultFenceCases,
} from "../../../../../shared/src/__tests__/tool-result-fence-fixtures";
import {
	highlightCode,
	openLinksInNewTab,
	renderMarkdown,
	splitOnThinkingBlocks,
} from "../markdown";

// ---------------------------------------------------------------------------
// DOMPurify instance backed by jsdom — used only for XSS tests (AC5.*)
// so those tests exercise real sanitization rather than passthrough.
// ---------------------------------------------------------------------------
const { window: jsdomWindow } = new JSDOM("<!DOCTYPE html>");
const jsdomDOMPurify = createDOMPurify(jsdomWindow as any);
const realSanitize = (html: string): string =>
	jsdomDOMPurify.sanitize(html, {
		ADD_ATTR: ["style"],
		ADD_TAGS: ["details", "summary"],
	});

// Passthrough sanitizer for structural/rendering tests — no DOM dependency.
const passthroughSanitize = (html: string): string => html;

// ---------------------------------------------------------------------------
// Links open in a new tab (#591)
// ---------------------------------------------------------------------------
describe("renderMarkdown links (#591)", () => {
	const doc = jsdomWindow.document;
	const anchors = (html: string): HTMLAnchorElement[] => {
		const t = doc.createElement("template");
		t.innerHTML = html;
		return [...t.content.querySelectorAll("a")] as HTMLAnchorElement[];
	};
	const expectNewTab = (a: HTMLAnchorElement) => {
		expect(a.getAttribute("target")).toBe("_blank");
		expect(a.getAttribute("rel")).toBe("noopener noreferrer");
	};

	it("opens an external markdown link in a new tab after real sanitization", async () => {
		const html = await renderMarkdown("see [docs](https://example.com/docs)", realSanitize, doc);
		const [a] = anchors(html);
		expect(a.getAttribute("href")).toBe("https://example.com/docs");
		expectNewTab(a);
	});

	it("opens same-origin absolute and relative links in a new tab", async () => {
		const html = await renderMarkdown(
			"[thread](/line/abc) and [here](http://localhost:3001/#/mcp) and [frag](#top)",
			realSanitize,
			doc,
		);
		const links = anchors(html);
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"/line/abc",
			"http://localhost:3001/#/mcp",
			"#top",
		]);
		for (const a of links) expectNewTab(a);
	});

	it("opens autolinks and raw HTML anchors in a new tab, overriding their target and rel", async () => {
		const html = await renderMarkdown(
			'<https://example.org> <a href="/x" target="_self" rel="opener">x</a>',
			realSanitize,
			doc,
		);
		const links = anchors(html);
		expect(links).toHaveLength(2);
		for (const a of links) expectNewTab(a);
	});

	it("rewrites links inside thinking blocks too", async () => {
		const html = await renderMarkdown(
			"<thinking>see [a](https://a.example)</thinking>",
			realSanitize,
			doc,
		);
		expectNewTab(anchors(html)[0]);
	});

	it("leaves HTML without links untouched and passes through without a DOM", () => {
		expect(openLinksInNewTab("<p>plain</p>", doc)).toBe("<p>plain</p>");
		expect(openLinksInNewTab('<a href="/x">x</a>', undefined)).toBe('<a href="/x">x</a>');
	});
});

// ---------------------------------------------------------------------------
// splitOnThinkingBlocks
// ---------------------------------------------------------------------------
describe("splitOnThinkingBlocks", () => {
	it("returns single text segment when no thinking blocks present", () => {
		const result = splitOnThinkingBlocks("hello world");
		expect(result).toEqual([{ kind: "text", text: "hello world" }]);
	});

	it("returns empty array for empty input", () => {
		const result = splitOnThinkingBlocks("");
		expect(result).toEqual([]);
	});

	it("splits a single thinking block with surrounding text", () => {
		const result = splitOnThinkingBlocks("before<thinking>inner</thinking>after");
		expect(result).toEqual([
			{ kind: "text", text: "before" },
			{ kind: "thinking", text: "inner" },
			{ kind: "text", text: "after" },
		]);
	});

	it("handles thinking block at start with no leading text", () => {
		const result = splitOnThinkingBlocks("<thinking>inner</thinking>after");
		expect(result).toEqual([
			{ kind: "thinking", text: "inner" },
			{ kind: "text", text: "after" },
		]);
	});

	it("handles thinking block at end with no trailing text", () => {
		const result = splitOnThinkingBlocks("before<thinking>inner</thinking>");
		expect(result).toEqual([
			{ kind: "text", text: "before" },
			{ kind: "thinking", text: "inner" },
		]);
	});

	it("splits multiple thinking blocks", () => {
		const result = splitOnThinkingBlocks("<thinking>a</thinking>mid<thinking>b</thinking>");
		expect(result).toEqual([
			{ kind: "thinking", text: "a" },
			{ kind: "text", text: "mid" },
			{ kind: "thinking", text: "b" },
		]);
	});

	it("is case-insensitive for the thinking tag", () => {
		const result = splitOnThinkingBlocks("<THINKING>content</THINKING>");
		expect(result).toEqual([{ kind: "thinking", text: "content" }]);
	});
});

// ---------------------------------------------------------------------------
// renderMarkdown — plain text and basic markdown elements
// ---------------------------------------------------------------------------
describe("renderMarkdown — plain text and markdown elements", () => {
	it("passes through plain text", async () => {
		const html = await renderMarkdown("hello world", passthroughSanitize);
		expect(html).toContain("hello world");
	});

	it("renders an h1 header", async () => {
		const html = await renderMarkdown("# Hello", passthroughSanitize);
		expect(html).toContain("<h1>");
		expect(html).toContain("Hello");
	});

	it("renders an h2 header", async () => {
		const html = await renderMarkdown("## SubHead", passthroughSanitize);
		expect(html).toContain("<h2>");
	});

	it("renders **bold** as <strong>", async () => {
		const html = await renderMarkdown("**bold text**", passthroughSanitize);
		expect(html).toContain("<strong>");
		expect(html).toContain("bold text");
	});

	it("renders an unordered list", async () => {
		const html = await renderMarkdown("- item one\n- item two", passthroughSanitize);
		expect(html).toContain("<ul>");
		expect(html).toContain("<li>");
		expect(html).toContain("item one");
	});

	it("renders inline code with <code> tag", async () => {
		const html = await renderMarkdown("use `console.log()` here", passthroughSanitize);
		expect(html).toContain("<code>");
		expect(html).toContain("console.log()");
	});
});

// ---------------------------------------------------------------------------
// renderMarkdown — table wrapped in .table-wrap
// ---------------------------------------------------------------------------
describe("renderMarkdown — tables", () => {
	it("wraps a markdown table in a .table-wrap div", async () => {
		const md = "| Col A | Col B |\n| ----- | ----- |\n| cell1 | cell2 |";
		const html = await renderMarkdown(md, passthroughSanitize);
		expect(html).toContain('<div class="table-wrap">');
		expect(html).toContain("<table>");
	});
});

// ---------------------------------------------------------------------------
// renderMarkdown — fenced code blocks (AC2)
// ---------------------------------------------------------------------------
describe("renderMarkdown — fenced code blocks", () => {
	for (const fixture of toolResultFenceCases) {
		it(`matches the uncut tail when ${fixture[0]}`, async () => {
			const lines = fenceCaseSource(fixture);
			const tailMarkup = async (source: string) => {
				const template = jsdomWindow.document.createElement("template");
				template.innerHTML = await renderMarkdown(source, realSanitize);
				const row = [...template.content.querySelectorAll("code .line, h1")].find((el) =>
					el.textContent?.includes("314159"),
				);
				if (row?.tagName === "H1") return row.outerHTML;
				if (!row) {
					// Some container forms render as plain code rather than Shiki rows.
					const walker = jsdomWindow.document.createTreeWalker(template.content, 4);
					for (let node = walker.nextNode(); node; node = walker.nextNode()) {
						if (node.textContent?.includes("314159")) {
							return JSON.stringify([
								node.parentElement?.tagName,
								node.textContent.split("\n").find((line) => line.includes("314159")),
							]);
						}
					}
					return undefined;
				}
				// Shiki can style whitespace separately on the marker path. Check
				// indentation and content exactly, and styles on visible tokens.
				return JSON.stringify([
					row.textContent,
					[...row.querySelectorAll("span")].flatMap((span) => {
						const text = span.textContent?.trim();
						return text ? [[text, span.getAttribute("style")]] : [];
					}),
				]);
			};
			const full = await tailMarkup(lines.join("\n"));
			expect(full).toContain("314159");
			const clipped = clipToolResultSourceLines(lines);
			expect(await tailMarkup(clipped)).toBe(full);
			if (fixture[4]) {
				const template = jsdomWindow.document.createElement("template");
				template.innerHTML = await renderMarkdown(clipped, realSanitize);
				const marker = [...template.content.querySelectorAll("code .line > span[style]")].find(
					(span) => /^… \d+ more lines? · inspect$/.test(span.textContent?.trim() ?? ""),
				);
				const reference = await highlightCode("/* marker */", "javascript", realSanitize);
				expect(marker).toBeDefined();
				expect(reference).toContain(
					`<span style="${marker?.getAttribute("style")}">/* marker */</span>`,
				);
			}
		});
	}
	it.each([
		[
			"aux line clip",
			clipToolResultSourceLines([
				"```js",
				"const value = `head",
				...Array.from({ length: 36 }, () => "body"),
				"tail`",
				"const after = 42;",
				"```",
			]),
			/^… \d+ more lines · inspect$/,
		],
		[
			"tool-result byte cap",
			capToolResultContent(
				`\`\`\`js\nconst value = \`head\n${"x".repeat(MAX_TOOL_RESULT_BYTES)}\ntail\`;\nconst after = 42;\n\`\`\``,
			),
			/^\.\.\. \[truncated /,
		],
	])(
		"styles the %s marker and preserves the fenced tail",
		async (_label, source, markerPattern) => {
			const marker = source.split("\n").find((line) => markerPattern.test(line));
			expect(marker).toBeDefined();
			const render = async (text: string) => {
				const template = jsdomWindow.document.createElement("template");
				template.innerHTML = await renderMarkdown(text, realSanitize);
				return (token: string) =>
					[...template.content.querySelectorAll("code span[style]")]
						.find((span) => span.textContent?.trim() === token)
						?.getAttribute("style");
			};
			const reference = await render(
				"```js\n/* marker */\nconst value = `head\ntail`;\nconst after = 42;\n```",
			);
			const clipped = await render(source);
			expect(reference("/* marker */")).toBeDefined();
			expect(clipped(marker ?? "")).toBe(reference("/* marker */"));
			expect(reference("tail")).toBeDefined();
			expect(clipped("tail")).toBe(reference("tail"));
			expect(reference("42")).toBeDefined();
			expect(clipped("42")).toBe(reference("42"));
		},
	);
	it("renders fenced code with a known language using Shiki inline styles (AC2.1)", async () => {
		const html = await renderMarkdown("```javascript\nconst x = 1;\n```", passthroughSanitize);
		// Shiki emits style="color:..." on token spans
		expect(html).toMatch(/style="[^"]*color:/);
	});

	it("styles an aux clip marker in an untagged fence without coloring its source lines", async () => {
		const source = clipToolResultSourceLines([
			"```",
			...Array.from({ length: 34 }, () => "source"),
			"```",
		]);
		const html = await renderMarkdown(source, realSanitize);
		expect(html).toMatch(/<span style="color:[^"]*">… 4 more lines · inspect<\/span>/);
		expect(html).not.toMatch(/<span style="[^"]*">source<\/span>/);
	});

	it("renders fenced code with no language without Shiki color styles (AC2.2)", async () => {
		const html = await renderMarkdown("```\nsome plain code\n```", passthroughSanitize);
		// Must contain a code/pre element
		expect(html).toMatch(/<code|<pre/);
		// Must NOT have Shiki inline color styles
		expect(html).not.toMatch(/style="[^"]*color:/);
		// Must preserve the code content (not replace with empty string)
		expect(html).toContain("some plain code");
	});
});

// ---------------------------------------------------------------------------
// renderMarkdown — mermaid diagram fences (#92)
// ---------------------------------------------------------------------------
describe("renderMarkdown — mermaid fences", () => {
	it('emits a <pre class="mermaid"> carrier instead of a highlighted code block', async () => {
		const html = await renderMarkdown("```mermaid\ngraph TD; A-->B;\n```", passthroughSanitize);
		expect(html).toContain('<pre class="mermaid">');
		// Source is preserved as text content for the client renderer.
		expect(html).toContain("graph TD; A--&gt;B;");
		// Not routed through Shiki (no inline color token styles).
		expect(html).not.toMatch(/style="[^"]*color:/);
	});

	it("escapes HTML metacharacters in the mermaid source", async () => {
		const html = await renderMarkdown(
			'```mermaid\ngraph LR; A["<script>"] --> B;\n```',
			passthroughSanitize,
		);
		expect(html).toContain('<pre class="mermaid">');
		// The raw "<script>" inside the diagram source must be escaped, not live markup.
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;script&gt;");
	});

	it("survives DOMPurify with the mermaid class intact", async () => {
		const html = await renderMarkdown("```mermaid\ngraph TD; A-->B;\n```", realSanitize);
		expect(html).toContain("mermaid");
		expect(html).toContain("<pre");
	});

	it("leaves a non-mermaid fence on the Shiki highlight path", async () => {
		const html = await renderMarkdown("```javascript\nconst x = 1;\n```", passthroughSanitize);
		expect(html).not.toContain('<pre class="mermaid">');
		expect(html).toMatch(/style="[^"]*color:/);
	});
});

// ---------------------------------------------------------------------------
// renderMarkdown — thinking blocks (AC3)
// ---------------------------------------------------------------------------
describe("renderMarkdown — thinking blocks", () => {
	it("renders a single thinking block as a collapsed <details> element (AC3.1)", async () => {
		const html = await renderMarkdown("<thinking>my reasoning</thinking>", passthroughSanitize);
		expect(html).toContain("<details");
		expect(html).toContain("<summary>Thinking...</summary>");
		expect(html).toContain("my reasoning");
		// Must NOT have 'open' attribute — collapsed by default
		expect(html).not.toMatch(/<details[^>]*\bopen\b/);
	});

	it("renders markdown inside a thinking block (AC3.2)", async () => {
		const html = await renderMarkdown(
			"<thinking>## Header\n- list item</thinking>",
			passthroughSanitize,
		);
		expect(html).toContain("<details");
		expect(html).toContain("<h2>");
		expect(html).toContain("<li>");
	});

	it("renders multiple thinking blocks as separate <details> elements (AC3.3)", async () => {
		const html = await renderMarkdown(
			"<thinking>first</thinking>middle text<thinking>second</thinking>",
			passthroughSanitize,
		);
		const detailsCount = (html.match(/<details/g) ?? []).length;
		expect(detailsCount).toBe(2);
		expect(html).toContain("middle text");
	});

	it("renders a message with no thinking blocks with no <details> elements (AC3.4)", async () => {
		const html = await renderMarkdown("just a normal message", passthroughSanitize);
		expect(html).not.toContain("<details");
	});
});

// ---------------------------------------------------------------------------
// renderMarkdown — XSS safety / DOMPurify (AC5)
// Uses realSanitize (jsdom-backed DOMPurify) for authentic sanitization.
// ---------------------------------------------------------------------------
describe("renderMarkdown — XSS safety", () => {
	it("strips <script> tags from output (AC5.1)", async () => {
		const html = await renderMarkdown("hello <script>alert('xss')</script> world", realSanitize);
		expect(html).not.toContain("<script");
		expect(html).not.toContain("alert('xss')");
	});

	it("strips onclick attributes from output (AC5.2)", async () => {
		const html = await renderMarkdown('click <a href="#" onclick="evil()">here</a>', realSanitize);
		expect(html).not.toContain("onclick");
	});

	it("preserves Shiki inline style attributes after DOMPurify (AC5.3)", async () => {
		const html = await renderMarkdown("```javascript\nconst x = 1;\n```", realSanitize);
		// Shiki color styles must survive sanitization
		expect(html).toMatch(/style="[^"]*color:/);
	});

	it("preserves <details> and <summary> tags from thinking blocks after DOMPurify (AC5.4)", async () => {
		const html = await renderMarkdown("<thinking>reasoning here</thinking>", realSanitize);
		expect(html).toContain("<details");
		expect(html).toContain("<summary>");
	});
});

// ---------------------------------------------------------------------------
// highlightCode — standalone code highlighting
// ---------------------------------------------------------------------------
describe("highlightCode", () => {
	it("highlights TypeScript code with Shiki inline styles", async () => {
		const html = await highlightCode("const x: string = 'hello';", "typescript", realSanitize);
		// Shiki emits style="color:..." on token spans
		expect(html).toMatch(/style="[^"]*color:/);
		expect(html).toContain("hello");
	});

	it("highlights JavaScript code with Shiki inline styles", async () => {
		const html = await highlightCode("const x = 42;", "javascript", realSanitize);
		expect(html).toMatch(/style="[^"]*color:/);
	});

	it("falls back to plaintext for unsupported languages", async () => {
		const html = await highlightCode("some code", "unknown-lang", realSanitize);
		// Should still produce valid HTML, but without Shiki colors
		expect(html).toMatch(/<pre|<code/);
		expect(html).toContain("some code");
	});

	it("returns sanitized HTML with DOMPurify", async () => {
		const html = await highlightCode("const x = 1;", "javascript", realSanitize);
		// Should not contain any raw HTML tags outside of the expected pre/code/span structure
		// Check that it's been through DOMPurify by looking for expected Shiki structure
		expect(html).toMatch(/<pre/);
	});

	it("preserves code content exactly as provided", async () => {
		const code = "function hello() {\n\treturn 'world';\n}";
		const html = await highlightCode(code, "javascript", realSanitize);
		// Content should be preserved in the output
		expect(html).toContain("function");
		expect(html).toContain("hello");
		expect(html).toContain("world");
	});

	it("renders Python code with Shiki inline styles", async () => {
		const html = await highlightCode("def hello():\n\treturn 'world'", "python", realSanitize);
		expect(html).toMatch(/style="[^"]*color:/);
		expect(html).toContain("hello");
	});

	it("renders SQL code with Shiki inline styles", async () => {
		const html = await highlightCode("SELECT * FROM users;", "sql", realSanitize);
		expect(html).toMatch(/style="[^"]*color:/);
	});
});

describe("highlightCode heredocs (tool-input shell commands)", () => {
	it("renders heredoc bodies as strings, not comments, keywords or numbers", async () => {
		const cmd =
			"cat > /tmp/rel-gate.md <<'EOF'\n## What happened\nthe #170 check) for the release: 12 jobs\nEOF\ncat <<A; cat <<B\n# a\nA\n# b for 3\nB\necho done";
		const html = await highlightCode(cmd, "bash", passthroughSanitize);
		const bodyColor = /<span style="color:([^";]+)">## What happened<\/span>/.exec(html)?.[1];
		expect(bodyColor).toBeDefined();
		expect(html).toContain(
			`<span style="color:${bodyColor}">the #170 check) for the release: 12 jobs</span>`,
		);
		expect(html).toContain(`<span style="color:${bodyColor}"># b for 3</span>`);
		expect(html).not.toContain("font-style:italic");
	});
});
