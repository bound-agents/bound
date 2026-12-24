import { beforeEach, describe, expect, it } from "bun:test";
import { JSDOM } from "jsdom";
import type { MermaidLoader } from "../mermaid";

// mermaid.ts turns `<pre class="mermaid">` carriers into rendered SVG via a
// dynamically-imported mermaid module. We stub that module so the action's
// behavior — one-time render, idempotent data-processed marking, error
// fallback, and empty-source skip — is exercised without the real (large)
// mermaid bundle or a browser.

type RenderResult = { svg: string };
const renderState: {
	render: (id: string, source: string) => Promise<RenderResult>;
	initializeCalls: unknown[];
	renderCalls: { id: string; source: string }[];
	initializeThrows: boolean;
} = {
	render: async (id) => ({ svg: `<svg data-id="${id}">ok</svg>` }),
	initializeCalls: [],
	renderCalls: [],
	initializeThrows: false,
};

const load: MermaidLoader = async () => ({
	initialize(config: unknown) {
		if (renderState.initializeThrows) throw new Error("init boom");
		renderState.initializeCalls.push(config);
	},
	async render(id: string, source: string) {
		renderState.renderCalls.push({ id, source });
		return renderState.render(id, source);
	},
});

// A single local JSDOM document, never installed on globalThis — mutating the
// global window/document here would leak into later Svelte component tests in
// the full suite (they expect the svelte-test-plugin's own baseline). The
// mermaid action only touches the node it is handed, so a document built from a
// local JSDOM is enough.
const localDoc = new JSDOM("<!doctype html><html><body></body></html>").window.document;

/** Build a container holding mermaid carriers with the given source strings. */
function container(...sources: string[]): HTMLElement {
	const node = localDoc.createElement("div");
	for (const src of sources) {
		const pre = localDoc.createElement("pre");
		pre.className = "mermaid";
		pre.textContent = src;
		node.appendChild(pre);
	}
	return node as unknown as HTMLElement;
}

describe("renderDiagrams", () => {
	beforeEach(() => {
		renderState.render = async (id) => ({ svg: `<svg data-id="${id}">ok</svg>` });
		renderState.initializeCalls = [];
		renderState.renderCalls = [];
		renderState.initializeThrows = false;
	});

	it("renders a carrier to SVG and marks it processed and rendered", async () => {
		const { renderDiagrams } = await import("../mermaid");
		const node = container("graph TD; A-->B");
		await renderDiagrams(node, load);

		const block = node.querySelector("pre.mermaid") as HTMLElement;
		expect(block.getAttribute("data-processed")).toBe("true");
		expect(block.classList.contains("mermaid-rendered")).toBe(true);
		expect(block.querySelector(".mermaid-diagram")?.innerHTML).toContain("<svg");
		expect(renderState.renderCalls).toHaveLength(1);
		expect(renderState.renderCalls[0].source).toBe("graph TD; A-->B");
	});

	it("does not re-render an already-processed block on update", async () => {
		const { renderDiagrams } = await import("../mermaid");
		const node = container("graph TD; A-->B");
		await renderDiagrams(node, load);
		expect(renderState.renderCalls).toHaveLength(1);

		// A second update with the same (now-processed) carrier renders nothing new.
		await renderDiagrams(node, load);
		expect(renderState.renderCalls).toHaveLength(1);
	});

	it("skips carriers whose source is blank but still marks them processed", async () => {
		const { renderDiagrams } = await import("../mermaid");
		const node = container("   ");
		await renderDiagrams(node, load);

		const block = node.querySelector("pre.mermaid") as HTMLElement;
		expect(block.getAttribute("data-processed")).toBe("true");
		expect(renderState.renderCalls).toHaveLength(0);
	});

	it("falls back to an error class and title when render throws", async () => {
		renderState.render = async () => {
			throw new Error("bad diagram syntax");
		};
		const { renderDiagrams } = await import("../mermaid");
		const node = container("not a diagram");
		await renderDiagrams(node, load);

		const block = node.querySelector("pre.mermaid") as HTMLElement;
		expect(block.classList.contains("mermaid-error")).toBe(true);
		expect(block.getAttribute("title")).toBe("bad diagram syntax");
		// Raw source stays visible beside a compact parse-error note (#632).
		expect(block.textContent).toContain("not a diagram");
		expect(block.querySelector(".mermaid-error-note")?.textContent).toBe(
			"Diagram error: bad diagram syntax",
		);
	});

	it("strips script and event-handler payloads from the rendered SVG (#636)", async () => {
		renderState.render = async () => ({
			svg:
				'<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script>' +
				'<g onclick="alert(3)"><text dominant-baseline="middle">label</text></g>' +
				'<foreignObject><div onmouseover="alert(4)">html label<img src="x" onerror="alert(5)"></div></foreignObject>' +
				'<a href="javascript:alert(6)"><text>link</text></a></svg>',
		});
		const { renderDiagrams } = await import("../mermaid");
		const node = container("graph TD; A-->B");
		await renderDiagrams(node, load);

		const diagram = node.querySelector(".mermaid-diagram") as HTMLElement;
		const html = diagram.innerHTML;
		expect(diagram.querySelector("svg")).not.toBeNull();
		expect(diagram.querySelector("script")).toBeNull();
		expect(html).not.toMatch(/\son\w+=/i);
		expect(html).not.toContain("javascript:");
		expect(html).not.toContain("alert(2)");
		// Mermaid's label plumbing survives the sanitizer.
		expect(html).toContain('dominant-baseline="middle"');
		expect(html).toContain("html label");
	});

	it("filters SVG and HTML-label resources without losing theme styles or fragment references", async () => {
		const { window } = new JSDOM("<!doctype html><pre class='mermaid'>diagram</pre>", {
			url: "https://bound.test/",
			runScripts: "dangerously",
		});
		try {
			const { renderDiagrams } = await import("../mermaid");
			const svg = `<svg xmlns="http://www.w3.org/2000/svg">
				<style>@import "https://images.test/theme.css"; .node { fill: red; marker-end: url(#arrow); background: url(https://images.test/bg.png); }</style>
				<defs><marker id="arrow"/><filter id="filter"><feImage href="https://images.test/filter.png"/></filter></defs>
				<path marker-end="url(#arrow)" fill="url(https://images.test/paint.svg#color)" style="stroke: blue; filter: url(#filter); background: url(https://images.test/style.png)"/>
				<image href="https://images.test/node.png"/><image xlink:href="https://images.test/other.png"/>
				<foreignObject><div>Label<img src="https://images.test/label.png"/><form><button>Control</button></form></div></foreignObject>
			</svg>`;
			await renderDiagrams(window.document.body, async () => ({
				initialize() {},
				async render() {
					return { svg };
				},
			}));
			const diagram = window.document.querySelector(".mermaid-diagram");
			const rendered = diagram?.querySelector("svg");
			if (!diagram || !rendered) throw new Error("Missing rendered SVG");
			expect(rendered.outerHTML).not.toContain("images.test");
			expect(rendered.querySelector("form, button, image, feImage, img")).toBeNull();
			const buttons = diagram.querySelectorAll("button");
			expect(buttons).toHaveLength(3);
			expect(buttons[0].textContent).toBe("Load image from images.test");
			buttons[0].click();
			expect(diagram.querySelector("img")?.src).toBe("https://images.test/node.png");
			expect(diagram.querySelector("foreignObject")?.textContent).toContain("Label");
			expect(diagram.querySelector("style")?.textContent).toContain("fill: red");
			expect(diagram.querySelector("style")?.textContent).toMatch(/url\("?#arrow"?\)/);
			expect(diagram.querySelector("path")?.getAttribute("marker-end")).toBe("url(#arrow)");
			expect(diagram.querySelector("path")?.getAttribute("style")).toMatch(/url\("?#filter"?\)/);
		} finally {
			window.close();
		}
	});

	it("is a no-op when there are no unprocessed carriers", async () => {
		const { renderDiagrams } = await import("../mermaid");
		const node = localDoc.createElement("div") as unknown as HTMLElement;
		await renderDiagrams(node, load);
		expect(renderState.renderCalls).toHaveLength(0);
	});
});
