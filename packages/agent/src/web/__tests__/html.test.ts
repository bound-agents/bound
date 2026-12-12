import { describe, expect, it } from "bun:test";
import { decodeHtmlEntities, extractHtmlTitle, htmlToMarkdown, htmlToText } from "../html";

describe("decodeHtmlEntities", () => {
	it("decodes named, decimal, and hex references and keeps unknown ones", () => {
		expect(decodeHtmlEntities("a &amp; b &lt;c&gt; &#65;&#x42; &nbsp;&mdash; &bogus;")).toBe(
			"a & b <c> AB  — &bogus;",
		);
	});

	it("leaves invalid code points verbatim", () => {
		expect(decodeHtmlEntities("&#xD800; &#0;")).toBe("&#xD800; &#0;");
	});
});

describe("extractHtmlTitle", () => {
	it("returns the collapsed title text", () => {
		expect(extractHtmlTitle("<html><head><title> Hello\n &amp; World </title></head></html>")).toBe(
			"Hello & World",
		);
		expect(extractHtmlTitle("<p>no title</p>")).toBeNull();
	});

	it("drops nested tags, including attributes with a quoted >", () => {
		expect(extractHtmlTitle("<title>A <b><i>bold</i></b> title</title>")).toBe("A bold title");
		expect(extractHtmlTitle('<title>x<span data-a="1>2">y</span>z</title>')).toBe("xyz");
	});

	it("decodes an entity-encoded script tag as text without reintroducing markup", () => {
		expect(extractHtmlTitle("<title>&lt;script&gt;alert(1)&lt;/script&gt;</title>")).toBe(
			"<script>alert(1)</script>",
		);
		expect(extractHtmlTitle("<title><scr<script>ipt>x</title>")).not.toContain("<script");
	});
});

describe("htmlToMarkdown", () => {
	it("converts headings, paragraphs, emphasis, and resolved links", () => {
		const md = htmlToMarkdown(
			'<h1>Title</h1><p>Some <strong>bold</strong> and <em>soft</em> text with <a href="/docs">a link</a>.</p>',
			"https://example.com/base/page",
		);
		expect(md).toBe(
			"# Title\n\nSome **bold** and *soft* text with [a link](https://example.com/docs).",
		);
	});

	it("drops scripts, styles, comments, and head content", () => {
		const md = htmlToMarkdown(
			"<html><head><title>T</title><style>p{}</style></head><body><!-- hi --><script>alert(1)</script><p>Kept</p><noscript>no</noscript></body></html>",
		);
		expect(md).toBe("Kept");
	});

	it("renders lists, nested lists, and ordered numbering", () => {
		const md = htmlToMarkdown(
			"<ul><li>one</li><li>two<ul><li>inner</li></ul></li></ul><ol><li>a</li><li>b</li></ol>",
		);
		expect(md).toContain("- one\n- two");
		expect(md).toContain("  - inner");
		expect(md).toContain("1. a\n2. b");
	});

	it("fences preformatted code and keeps its whitespace", () => {
		const md = htmlToMarkdown(
			"<p>Run <code>ls</code>:</p><pre><code>a  b\n  c &lt;d&gt;</code></pre>",
		);
		expect(md).toContain("Run `ls`:");
		expect(md).toContain("```\na  b\n  c <d>\n```");
	});

	it("renders tables as pipe rows with a header separator", () => {
		const md = htmlToMarkdown(
			"<table><tr><th>K</th><th>V</th></tr><tr><td>a</td><td>1</td></tr></table>",
		);
		expect(md).toContain("| K | V |\n| --- | --- |\n| a | 1 |");
	});

	it("renders images and blockquotes, and refuses javascript: links", () => {
		const md = htmlToMarkdown(
			'<blockquote><p>quoted</p></blockquote><img src="a.png" alt="pic"><a href="javascript:alert(1)">x</a>',
			"https://example.com/",
		);
		expect(md).toContain("> quoted");
		expect(md).toContain("![pic](https://example.com/a.png)");
		expect(md).not.toContain("javascript:");
	});

	it("escapes Markdown control characters in text", () => {
		expect(htmlToMarkdown("<p>a*b_c [d]</p>")).toBe("a\\*b\\_c \\[d\\]");
	});

	it("drops empty links", () => {
		expect(htmlToMarkdown('<p>x<a href="/y"></a>z</p>', "https://e.com/")).toBe("xz");
	});
});

describe("htmlToText", () => {
	it("extracts readable text with block breaks and list markers", () => {
		const text = htmlToText(
			"<h1>Head</h1><p>First &amp; <b>bold</b></p><script>x()</script><ul><li>one</li><li>two</li></ul>",
		);
		expect(text).toBe("Head\n\nFirst & bold\n\n- one\n- two");
	});
});
