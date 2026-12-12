import { describe, expect, it } from "bun:test";
import {
	VISUALIZER_RENDER_INTERVAL_MS,
	VISUALIZER_SVG_COUNT,
	VISUALIZER_SVG_EXPORT_REQUEST,
	VISUALIZER_SVG_EXPORT_RESPONSE,
	VISUALIZER_WIDGET_HTML,
	VISUALIZER_WIDGET_RUNTIME,
} from "@bound/shared/visualizer-widget";
import { JSDOM, VirtualConsole } from "jsdom";

// Runs the bound-visualizer widget runtime (#552b) against a private jsdom
// window: the shell markup without its inline script, then the runtime body
// invoked with that window. The host side of the postMessage protocol is
// simulated by capturing `postMessage` and dispatching MessageEvents whose
// source is the window itself (a top-level jsdom window is its own parent).

const SHELL_BODY = (() => {
	const dom = new JSDOM(VISUALIZER_WIDGET_HTML);
	for (const s of dom.window.document.querySelectorAll("script")) s.remove();
	return dom.window.document.body.innerHTML;
})();

describe("visualizer widget shell body", () => {
	it("has no script and keeps the runtime's mount points", () => {
		expect(SHELL_BODY).not.toContain("<script");
		expect(SHELL_BODY).toContain("bv-root");
		expect(SHELL_BODY).toContain("bv-title");
		expect(SHELL_BODY).toContain("bv-error");
	});
});

interface Widget {
	window: Window & typeof globalThis;
	document: Document;
	root: HTMLElement;
	posted: Array<Record<string, unknown>>;
	send(data: unknown): void;
	partial(args: Record<string, unknown>): void;
	final(args: Record<string, unknown>): void;
}

function bootWidget(): Widget {
	const dom = new JSDOM(SHELL_BODY, {
		pretendToBeVisual: true,
		virtualConsole: new VirtualConsole(),
	});
	const window = dom.window as unknown as Window & typeof globalThis;
	const posted: Array<Record<string, unknown>> = [];
	(window as unknown as { postMessage: (m: unknown) => void }).postMessage = (msg: unknown) => {
		posted.push(msg as Record<string, unknown>);
	};
	new Function("window", "document", VISUALIZER_WIDGET_RUNTIME)(window, window.document);
	const send = (data: unknown) => {
		window.dispatchEvent(new window.MessageEvent("message", { data, source: window }));
	};
	return {
		window,
		document: window.document,
		root: window.document.getElementById("bv-root") as HTMLElement,
		posted,
		send,
		partial: (args) =>
			send({
				jsonrpc: "2.0",
				method: "ui/notifications/tool-input-partial",
				params: { arguments: args },
			}),
		final: (args) =>
			send({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: args } }),
	};
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("bound-visualizer widget runtime", () => {
	it("opens the MCP Apps handshake and maps host style variables onto Bound tokens", async () => {
		const w = bootWidget();
		const init = w.posted.find((m) => m.method === "ui/initialize");
		expect(init).toBeDefined();
		w.send({
			jsonrpc: "2.0",
			id: init?.id,
			result: { hostContext: { styles: { variables: { "--color-text-primary": "#123456" } } } },
		});
		await wait(0);
		expect(w.document.documentElement.style.getPropertyValue("--ink")).toBe("#123456");
		expect(w.posted.some((m) => m.method === "ui/notifications/initialized")).toBe(true);
	});

	it("throttles streaming partials and trims a half-written trailing tag", async () => {
		const w = bootWidget();
		w.partial({ title: "Flow", html: '<div class="a">one</div><div class="b">tw' });
		w.partial({ html: '<div class="a">one</div><div class="b">two</div><sp' });
		expect(w.root.innerHTML).toBe("");
		await wait(VISUALIZER_RENDER_INTERVAL_MS + 40);
		expect(w.root.innerHTML).toBe('<div class="a">one</div><div class="b">two</div>');
		expect(w.document.getElementById("bv-title")?.textContent).toBe("Flow");
	});

	it("morphs in place: existing nodes survive, attributes and text update", async () => {
		const w = bootWidget();
		w.partial({ html: '<svg viewBox="0 0 10 10"><rect id="r" width="1"/></svg>' });
		await wait(VISUALIZER_RENDER_INTERVAL_MS + 40);
		const rect = w.root.querySelector("#r");
		expect(rect).not.toBeNull();
		w.partial({
			html: '<svg viewBox="0 0 10 10"><rect id="r" width="5"/><circle r="2"/></svg><p>done',
		});
		await wait(VISUALIZER_RENDER_INTERVAL_MS + 40);
		expect(w.root.querySelector("#r")).toBe(rect);
		expect(rect?.getAttribute("width")).toBe("5");
		expect(w.root.querySelector("circle")?.namespaceURI).toBe("http://www.w3.org/2000/svg");
		expect(w.root.querySelector("p")?.textContent).toBe("done");
	});

	it("keeps scripts out of partial renders and runs them once on the final input", async () => {
		const w = bootWidget();
		const html = '<p id="x">x</p><script>window.__ran = (window.__ran || 0) + 1;</script>';
		w.partial({ html });
		await wait(VISUALIZER_RENDER_INTERVAL_MS + 40);
		expect(w.root.querySelector("script")).toBeNull();
		w.final({ title: "T", html });
		expect(w.root.querySelectorAll("script")).toHaveLength(1);
		expect(w.root.querySelector("script")?.textContent).toContain("__ran");
		// A repeated final input with the same html neither re-renders nor re-runs.
		w.final({ title: "T", html });
		expect(w.root.querySelectorAll("script")).toHaveLength(1);
		// Partials after the final input are ignored.
		w.partial({ html: "<p>stale</p>" });
		await wait(VISUALIZER_RENDER_INTERVAL_MS + 40);
		expect(w.root.querySelector("#x")).not.toBeNull();
	});

	it("announces top-level SVG counts and exports a standalone SVG", async () => {
		const w = bootWidget();
		w.document.documentElement.style.setProperty("--ink", "#1a1814");
		w.final({
			title: "Arch",
			html:
				'<style>.n { stroke: var(--ink); }</style><svg viewBox="0 0 20 20"><rect class="n" fill="var(--missing, #abc)" width="4"/>' +
				'<svg><circle r="1"/></svg></svg>',
		});
		const counts = w.posted.filter((m) => m.type === VISUALIZER_SVG_COUNT);
		expect(counts.at(-1)?.count).toBe(1);

		w.send({ type: VISUALIZER_SVG_EXPORT_REQUEST, id: 7 });
		const reply = w.posted.find((m) => m.type === VISUALIZER_SVG_EXPORT_RESPONSE);
		expect(reply?.id).toBe(7);
		expect(reply?.title).toBe("Arch");
		const svg = String(reply?.svg);
		expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
		expect(svg).toContain('fill="#abc"');
		expect(svg).toContain(".n { stroke:");
		expect(svg).not.toContain("var(--missing");
	});

	it("answers an export request with null when the widget holds no SVG", () => {
		const w = bootWidget();
		w.final({ title: "Calc", html: "<p>no art</p>" });
		w.send({ type: VISUALIZER_SVG_EXPORT_REQUEST, id: 3 });
		const reply = w.posted.find((m) => m.type === VISUALIZER_SVG_EXPORT_RESPONSE);
		expect(reply?.svg).toBeNull();
	});

	it("ignores messages from any window but its parent", () => {
		const w = bootWidget();
		w.window.dispatchEvent(
			new w.window.MessageEvent("message", {
				data: {
					jsonrpc: "2.0",
					method: "ui/notifications/tool-input",
					params: { arguments: { html: "<b>x</b>" } },
				},
				source: null,
			}),
		);
		expect(w.root.innerHTML).toBe("");
	});

	it("shows a failed tool result as an error banner", () => {
		const w = bootWidget();
		w.send({
			jsonrpc: "2.0",
			method: "ui/notifications/tool-result",
			params: { isError: true, content: [{ type: "text", text: "html too large" }] },
		});
		const banner = w.document.getElementById("bv-error");
		expect(banner?.hidden).toBe(false);
		expect(banner?.textContent).toBe("html too large");
	});
});
