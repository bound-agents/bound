import { afterAll, describe, expect, it } from "bun:test";
import { addCodeCopyButtons, codeTextOf, enhanceRenderedMarkdown } from "../../lib/md-enhance";
import { mermaidThemeVariables, renderDiagrams } from "../../lib/mermaid";
import { installDom } from "../harness/dom";

// #631 fenced-code copy buttons and #632 Mermaid rendering, driven through
// the DOM post-processing that runs over `{@html}` markdown.

const dom = installDom();
afterAll(() => dom.teardown());

function container(html: string): HTMLElement {
	const el = dom.document.createElement("div");
	el.className = "md-content";
	el.innerHTML = html;
	dom.document.body.appendChild(el);
	return el;
}

function fakeMermaid(render: (id: string, src: string) => Promise<{ svg: string }>) {
	const calls: Array<Record<string, unknown>> = [];
	return {
		calls,
		loader: async () => ({
			initialize: (config: Record<string, unknown>) => {
				calls.push(config);
			},
			render,
		}),
	};
}

describe("code copy buttons", () => {
	it("adds one copy button per fenced block and copies only the code", async () => {
		const el = container(
			'<pre><code>echo hi</code></pre><pre class="mermaid">graph TD</pre><p>x</p>',
		);
		const copied: string[] = [];
		const added = addCodeCopyButtons(el, async (t) => {
			copied.push(t);
			return true;
		});
		expect(added).toBe(1);
		// Idempotent across re-runs (action update).
		expect(addCodeCopyButtons(el)).toBe(0);
		const btn = el.querySelector(".md-code-copy") as HTMLButtonElement;
		expect(btn.getAttribute("aria-label")).toBe("Copy code");
		btn.click();
		await dom.settle(2);
		expect(copied).toEqual(["echo hi"]);
		expect(btn.textContent).toBe("Copied");
		expect(btn.hasAttribute("data-copied")).toBe(true);
		expect(codeTextOf(el.querySelector("pre") as HTMLElement)).toBe("echo hi");
		// Mermaid carriers are left to the diagram renderer.
		expect(el.querySelector("pre.mermaid .md-code-copy")).toBeNull();
	});

	it("reports failed copies", async () => {
		const el = container("<pre><code>x</code></pre>");
		addCodeCopyButtons(el, async () => false);
		const btn = el.querySelector(".md-code-copy") as HTMLButtonElement;
		btn.click();
		await dom.settle(2);
		expect(btn.textContent).toBe("Copy failed");
	});
});

describe("mermaid diagrams", () => {
	it("renders a diagram with a source toggle and copy action under strict security", async () => {
		const el = container('<pre class="mermaid">graph TD; A--&gt;B</pre>');
		const fake = fakeMermaid(async (_id, src) => ({ svg: `<svg data-src="${src.length}"></svg>` }));
		await renderDiagrams(el, fake.loader);
		const block = el.querySelector("pre.mermaid") as HTMLElement;
		expect(block.classList.contains("mermaid-rendered")).toBe(true);
		expect(block.querySelector(".mermaid-diagram svg")).not.toBeNull();
		expect(fake.calls[0]).toMatchObject({
			securityLevel: "strict",
			theme: "base",
			startOnLoad: false,
		});
		const source = block.querySelector(".mermaid-source") as HTMLElement;
		expect(source.hidden).toBe(true);
		expect(source.textContent).toBe("graph TD; A-->B");

		const toggle = block.querySelector('[data-mermaid-action="toggle"]') as HTMLButtonElement;
		toggle.click();
		expect(source.hidden).toBe(false);
		expect((block.querySelector(".mermaid-diagram") as HTMLElement).hidden).toBe(true);
		expect(toggle.getAttribute("aria-pressed")).toBe("true");
		toggle.click();
		expect(source.hidden).toBe(true);

		const copy = block.querySelector('[data-mermaid-action="copy"]') as HTMLButtonElement;
		copy.click();
		await dom.settle(2);
		const clip = dom.window.navigator.clipboard as unknown as { writes: string[] };
		expect(clip.writes.at(-1)).toBe("graph TD; A-->B");
	});

	it("falls back to the raw source with a compact error note on bad syntax", async () => {
		const el = container('<pre class="mermaid">graph ???</pre><p>after</p>');
		const fake = fakeMermaid(async () => {
			throw new Error("Parse error on line 1:\nExpecting 'NODE'");
		});
		await renderDiagrams(el, fake.loader);
		const block = el.querySelector("pre.mermaid") as HTMLElement;
		expect(block.classList.contains("mermaid-error")).toBe(true);
		expect(block.textContent).toContain("graph ???");
		expect(block.querySelector(".mermaid-error-note")?.textContent).toBe(
			"Diagram error: Parse error on line 1:",
		);
		// The rest of the message still renders.
		expect(el.querySelector("p")?.textContent).toBe("after");
	});

	it("renders each carrier once and skips non-diagram content without loading mermaid", async () => {
		let loads = 0;
		const loader = async () => {
			loads++;
			return { initialize() {}, render: async () => ({ svg: "<svg></svg>" }) };
		};
		const plain = container("<p>no diagrams</p>");
		await renderDiagrams(plain, loader);
		expect(loads).toBe(0);
		const el = container('<pre class="mermaid">graph LR; a--&gt;b</pre>');
		await renderDiagrams(el, loader);
		await renderDiagrams(el, loader);
		expect(loads).toBe(1);
	});

	it("leaves the source visible when the runtime fails to load", async () => {
		const el = container('<pre class="mermaid">graph TD; x</pre>');
		await renderDiagrams(el, async () => {
			throw new Error("offline");
		});
		const block = el.querySelector("pre.mermaid") as HTMLElement;
		expect(block.textContent).toBe("graph TD; x");
		expect(block.classList.contains("mermaid-rendered")).toBe(false);
	});

	it("maps paper-and-ink tokens into the base theme", () => {
		dom.document.documentElement.style.setProperty("--ink", "#101010");
		const vars = mermaidThemeVariables();
		expect(vars.primaryTextColor).toBe("#101010");
		expect(vars.background).toBeTruthy();
		dom.document.documentElement.style.removeProperty("--ink");
	});

	it("enhanceRenderedMarkdown runs both passes", async () => {
		const el = container('<pre><code>a</code></pre><pre class="mermaid">graph TD; q</pre>');
		const fake = fakeMermaid(async () => ({ svg: "<svg></svg>" }));
		await enhanceRenderedMarkdown(el, { copy: async () => true, loadMermaid: fake.loader });
		expect(el.querySelectorAll(".md-code-copy")).toHaveLength(1);
		expect(el.querySelector(".mermaid-rendered")).not.toBeNull();
	});
});
