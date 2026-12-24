import { expect, it } from "bun:test";
import createDOMPurify from "dompurify";
import { JSDOM } from "jsdom";
import { renderMarkdown } from "../markdown";
import { enhanceRenderedMarkdown } from "../md-enhance";

it("holds remote Markdown and raw HTML images until clicked, but preserves local images", async () => {
	const { window } = new JSDOM("<!doctype html>", { url: "http://localhost:3001" });
	const doc = window.document;
	const purify = createDOMPurify(window as unknown as Parameters<typeof createDOMPurify>[0]);
	const el = doc.createElement("div");
	el.innerHTML = await renderMarkdown(
		`![chart](https://remote.test/chart.png)\n\n<picture><source srcset="https://other.test/alt.png"><img src="/api/files/download?id=x" alt="local" srcset="https://other.test/alt.png"></picture>\n\n<img src="//remote.test/second.png" alt="second">`,
		(html, config) => purify.sanitize(html, config),
		doc,
	);
	await enhanceRenderedMarkdown(el);
	expect(el.querySelectorAll("img")).toHaveLength(1);
	expect(el.querySelector("img")?.getAttribute("src")).toBe("/api/files/download?id=x");
	expect(el.querySelector("[srcset]")).toBeNull();
	const buttons = el.querySelectorAll("button");
	expect(buttons).toHaveLength(2);
	expect(buttons[0].textContent).toContain("remote.test");
	buttons[0].click();
	const image = el.querySelector('img[alt="chart"]');
	expect(image?.getAttribute("src")).toBe("https://remote.test/chart.png");
	expect(image?.getAttribute("referrerpolicy")).toBe("no-referrer");
	expect(el.querySelector('img[alt="second"]')).toBeNull();
	window.close();
});

it.each([
	["image", '<img src="https://images.test/pixel.png">'],
	["style element", "<style>p { background: url(https://images.test/pixel.png) }</style>"],
	[
		"inline URL style",
		'<span style="background-image: url(https://images.test/pixel.png)">text</span>',
	],
	["image input", '<input type="image" src="https://images.test/pixel.png">'],
	["srcset", '<img src="/local.png" srcset="https://images.test/pixel.png 2x">'],
	[
		"placeholder attribute",
		'<button data-bound-remote-image="https://images.test/pixel.png">Image preview</button>',
	],
])("sanitizes %s in the first parse, including inside noscript", async (name, markup) => {
	const { window } = new JSDOM("<!doctype html>", {
		url: "http://localhost:3001",
		runScripts: "dangerously",
	});
	try {
		const doc = window.document;
		const purify = createDOMPurify(window as unknown as Parameters<typeof createDOMPurify>[0]);
		const el = doc.createElement("div");
		doc.body.append(el);
		const source = `<div>Visible text<noscript>${markup}</noscript>${markup}</div>`;
		let sanitizerInput = "";
		el.innerHTML = await renderMarkdown(
			source,
			(html, config) => {
				sanitizerInput = html;
				return purify.sanitize(html, config);
			},
			doc,
		);
		// Exercise the order even when this jsdom/DOMPurify pair drops the noscript subtree by default.
		expect(sanitizerInput).toBe(source);
		expect(el.querySelector("noscript, style, input, [srcset], [style*='url(']")).toBeNull();
		expect(el.querySelector('img[src^="https:"]')).toBeNull();
		const buttons = el.querySelectorAll("button[data-bound-remote-image]");
		expect([...buttons].map((button) => button.textContent)).toEqual(
			name === "image" ? ["Load image from images.test"] : [],
		);
	} finally {
		window.close();
	}
});

it("removes untrusted forms and controls without disabling image opt-in or task lists", async () => {
	const { window } = new JSDOM("<!doctype html>", {
		url: "http://localhost:3001",
		runScripts: "dangerously",
	});
	try {
		const doc = window.document;
		const purify = createDOMPurify(window as unknown as Parameters<typeof createDOMPurify>[0]);
		const el = doc.createElement("div");
		doc.body.append(el);
		el.innerHTML = await renderMarkdown(
			`<form action="/example"><button>Ordinary form control</button><select><option>one</option></select><textarea>text</textarea></form>

<input type="text"> <input type="checkbox"> <input type="checkbox" disabled autofocus form="other" formaction="/example">

- [x] done
- [ ] pending

![chart](https://images.test/chart.png)`,
			(html, config) => purify.sanitize(html, config),
			doc,
		);
		await enhanceRenderedMarkdown(el);
		expect(
			el.querySelector("form, select, textarea, [form], [formaction], [autofocus]"),
		).toBeNull();
		expect([...el.querySelectorAll("input")].map((input) => input.outerHTML)).toEqual([
			'<input type="checkbox" disabled="" checked="">',
			'<input type="checkbox" disabled="">',
		]);
		const [button] = el.querySelectorAll("button");
		expect(el.querySelectorAll("button")).toHaveLength(1);
		expect(button.textContent).toBe("Load image from images.test: chart");
		button.click();
		expect(el.querySelector("img")?.src).toBe("https://images.test/chart.png");
	} finally {
		window.close();
	}
});
