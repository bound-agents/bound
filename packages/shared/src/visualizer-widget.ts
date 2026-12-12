/**
 * Widget shell for the built-in `bound-visualizer` MCP App (#552).
 *
 * `ui://bound-visualizer/widget.html` is a lean host shell: Bound's Tokyo Metro
 * paper-and-ink tokens as CSS variables, a reset, and a small runtime that
 * speaks the MCP Apps postMessage protocol. The model's `show_widget` `html`
 * fragment streams in through `ui/notifications/tool-input-partial` and is
 * DOM-diffed into the page (throttled to one render per
 * {@link VISUALIZER_RENDER_INTERVAL_MS}, new elements fading in); the final
 * `ui/notifications/tool-input` renders the complete fragment and runs its
 * `<script>` tags once, in order. No charting or diagramming library ships in
 * the shell: widgets load them on demand from the CSP allowlist.
 *
 * SVG export rides a small side channel next to the JSON-RPC protocol: the host
 * frame controls send {@link VISUALIZER_SVG_EXPORT_REQUEST} and the runtime
 * answers with a standalone serialized SVG (CSS variables resolved, widget
 * styles inlined). The runtime also announces how many exportable SVGs the
 * widget holds so the host shows the controls only when they apply.
 */

import { trimHyphens } from "./strings.js";

/** Minimum gap between two streaming renders, in ms. */
export const VISUALIZER_RENDER_INTERVAL_MS = 150;

/** Host → widget: serialize the top-level SVG at `index` (default 0). */
export const VISUALIZER_SVG_EXPORT_REQUEST = "bound-visualizer:export-svg-request";

/** Widget → host: the serialized SVG answering an export request. */
export const VISUALIZER_SVG_EXPORT_RESPONSE = "bound-visualizer:export-svg";

/** Widget → host: number of top-level SVGs currently rendered. */
export const VISUALIZER_SVG_COUNT = "bound-visualizer:svg-count";

export interface VisualizerSvgExportRequest {
	type: typeof VISUALIZER_SVG_EXPORT_REQUEST;
	id: number;
	index?: number;
}

export interface VisualizerSvgExportResponse {
	type: typeof VISUALIZER_SVG_EXPORT_RESPONSE;
	id: number;
	svg: string | null;
	title: string;
}

export interface VisualizerSvgCountMessage {
	type: typeof VISUALIZER_SVG_COUNT;
	count: number;
}

/** Narrow an untrusted frame message to an SVG export response. */
export function isVisualizerSvgExportResponse(data: unknown): data is VisualizerSvgExportResponse {
	if (typeof data !== "object" || data === null) return false;
	const msg = data as Record<string, unknown>;
	return (
		msg.type === VISUALIZER_SVG_EXPORT_RESPONSE &&
		typeof msg.id === "number" &&
		(msg.svg === null || typeof msg.svg === "string") &&
		typeof msg.title === "string"
	);
}

/** Narrow an untrusted frame message to an SVG count announcement. */
export function isVisualizerSvgCountMessage(data: unknown): data is VisualizerSvgCountMessage {
	if (typeof data !== "object" || data === null) return false;
	const msg = data as Record<string, unknown>;
	return (
		msg.type === VISUALIZER_SVG_COUNT &&
		typeof msg.count === "number" &&
		Number.isInteger(msg.count) &&
		msg.count >= 0
	);
}

/** Download filename for an exported widget SVG, slugged from its title. */
export function visualizerSvgFilename(title: string): string {
	const dashed = title
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-");
	const slug = trimHyphens(trimHyphens(dashed).slice(0, 64));
	return `${slug || "widget"}.svg`;
}

/**
 * The widget runtime, as the body of a `function (window, document)`. Kept
 * separate from {@link VISUALIZER_WIDGET_HTML} so tests can run it against a
 * DOM implementation without a browser.
 */
export const VISUALIZER_WIDGET_RUNTIME = `"use strict";
var INTERVAL_MS = ${VISUALIZER_RENDER_INTERVAL_MS};
var EXPORT_REQUEST = "${VISUALIZER_SVG_EXPORT_REQUEST}";
var EXPORT_RESPONSE = "${VISUALIZER_SVG_EXPORT_RESPONSE}";
var SVG_COUNT = "${VISUALIZER_SVG_COUNT}";
var SVG_NS = "http://www.w3.org/2000/svg";
var root = document.getElementById("bv-root");
var titleEl = document.getElementById("bv-title");
var errorEl = document.getElementById("bv-error");
var nextId = 1;
var pending = {};
var timer = null;
var queued = null;
var finalHtml = null;
var scriptsRan = false;
var title = "";
var lastSvgCount = -1;
var animate = true;
var reduceMotion = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
var HOST_VARS = {
	"--color-background-primary": "--paper",
	"--color-background-secondary": "--paper-2",
	"--color-background-tertiary": "--paper-3",
	"--color-text-primary": "--ink",
	"--color-text-secondary": "--ink-2",
	"--color-text-tertiary": "--ink-3",
	"--color-text-disabled": "--ink-4",
	"--color-border-primary": "--rule-soft",
	"--color-border-secondary": "--rule-faint",
	"--color-text-danger": "--err",
	"--color-text-success": "--ok",
	"--color-text-warning": "--warn",
	"--font-sans": "--font-body",
	"--font-mono": "--font-mono"
};
var VAR_RE = /var\\(\\s*(--[A-Za-z0-9_-]+)\\s*(?:,([^()]*))?\\)/g;

function post(msg) { window.parent.postMessage(msg, "*"); }
function request(method, params) {
	var id = nextId++;
	post({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
	return new Promise(function (resolve, reject) { pending[id] = { resolve: resolve, reject: reject }; });
}
function notify(method, params) { post({ jsonrpc: "2.0", method: method, params: params || {} }); }

function applyHostContext(ctx) {
	var vars = ctx && ctx.styles && ctx.styles.variables;
	if (!vars) return;
	var style = document.documentElement.style;
	for (var key in vars) {
		if (!Object.prototype.hasOwnProperty.call(vars, key) || typeof vars[key] !== "string") continue;
		style.setProperty(key, vars[key]);
		if (HOST_VARS[key]) style.setProperty(HOST_VARS[key], vars[key]);
	}
}

function reportSize() {
	var el = document.documentElement;
	notify("ui/notifications/size-changed", { width: el.scrollWidth, height: el.scrollHeight });
}

// A streaming prefix can end inside a tag or an entity; drop that tail so the
// parser never paints half a tag as text.
function trimPartial(html) {
	var lt = html.lastIndexOf("<");
	if (lt > html.lastIndexOf(">")) html = html.slice(0, lt);
	return html.replace(/&[#a-zA-Z0-9]*$/, "");
}

// Template parsing is inert: no script runs and nothing loads until the
// nodes are imported into the live document.
function parse(html) {
	var tpl = document.createElement("template");
	tpl.innerHTML = html;
	var found = tpl.content.querySelectorAll("script");
	var scripts = [];
	for (var i = 0; i < found.length; i++) {
		scripts.push(found[i]);
		found[i].parentNode.removeChild(found[i]);
	}
	return { fragment: tpl.content, scripts: scripts };
}

function sameNode(a, b) {
	if (a.nodeType !== b.nodeType) return false;
	if (a.nodeType !== 1) return true;
	if (a.nodeName !== b.nodeName || a.namespaceURI !== b.namespaceURI) return false;
	var ai = a.getAttribute("id");
	var bi = b.getAttribute("id");
	return !ai || !bi || ai === bi;
}

function syncAttrs(from, to) {
	var i, a;
	for (i = from.attributes.length - 1; i >= 0; i--) {
		a = from.attributes[i];
		if (!to.hasAttributeNS(a.namespaceURI, a.localName)) from.removeAttributeNS(a.namespaceURI, a.localName);
	}
	for (i = 0; i < to.attributes.length; i++) {
		a = to.attributes[i];
		if (from.getAttributeNS(a.namespaceURI, a.localName) !== a.value) from.setAttributeNS(a.namespaceURI, a.name, a.value);
	}
}

function enter(node) {
	if (!animate || reduceMotion || node.nodeType !== 1 || typeof node.animate !== "function") return;
	node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: "ease-out" });
}

function morphNode(from, to) {
	if (from.nodeType !== 1) {
		if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
		return;
	}
	syncAttrs(from, to);
	if (from.localName === "style") {
		if (from.textContent !== to.textContent) from.textContent = to.textContent;
		return;
	}
	morphChildren(from, to);
}

function morphChildren(from, to) {
	var kids = Array.prototype.slice.call(to.childNodes);
	for (var i = 0; i < kids.length; i++) {
		var target = kids[i];
		var current = from.childNodes[i];
		if (!current) {
			var added = document.importNode(target, true);
			from.appendChild(added);
			enter(added);
		} else if (sameNode(current, target)) {
			morphNode(current, target);
		} else {
			var replaced = document.importNode(target, true);
			from.replaceChild(replaced, current);
			enter(replaced);
		}
	}
	while (from.childNodes.length > kids.length) from.removeChild(from.lastChild);
}

function topSvgs() {
	var all = root.querySelectorAll("svg");
	var out = [];
	for (var i = 0; i < all.length; i++) {
		var parent = all[i].parentElement;
		if (!parent || !parent.closest("svg")) out.push(all[i]);
	}
	return out;
}

function afterRender() {
	reportSize();
	var count = topSvgs().length;
	if (count !== lastSvgCount) {
		lastSvgCount = count;
		post({ type: SVG_COUNT, count: count });
	}
}

// Recreated script elements execute when inserted; external ones load in
// order so an inline script can use the library a preceding tag loaded.
function runScripts(list) {
	if (scriptsRan) return;
	scriptsRan = true;
	var i = 0;
	function next() {
		if (i >= list.length) { afterRender(); return; }
		var old = list[i++];
		var script = document.createElement("script");
		for (var j = 0; j < old.attributes.length; j++) script.setAttribute(old.attributes[j].name, old.attributes[j].value);
		script.textContent = old.textContent;
		if (script.hasAttribute("src")) {
			script.onload = next;
			script.onerror = next;
			root.appendChild(script);
		} else {
			root.appendChild(script);
			next();
		}
	}
	next();
}

function render(html, complete) {
	var parsed = parse(complete ? html : trimPartial(html));
	// A widget whose first paint is already complete (a reload, or the persisted
	// call taking over from the stream) appears at once instead of fading in.
	animate = !(complete && !root.firstChild);
	morphChildren(root, parsed.fragment);
	animate = true;
	if (complete) runScripts(parsed.scripts);
	afterRender();
}

function setTitle(text) {
	title = text;
	titleEl.textContent = text;
	titleEl.hidden = !text;
}

function onArgs(args, complete) {
	if (!args || typeof args !== "object") return;
	if (typeof args.title === "string") setTitle(args.title);
	if (typeof args.height === "number" && args.height > 0) root.style.minHeight = Math.min(args.height, 4000) + "px";
	if (typeof args.html !== "string") return;
	var html = args.html;
	if (complete) {
		if (timer) { window.clearTimeout(timer); timer = null; }
		queued = null;
		if (finalHtml === html) return;
		finalHtml = html;
		render(html, true);
		return;
	}
	if (finalHtml !== null) return;
	queued = html;
	// Throttle rather than debounce: a steady stream still repaints every
	// interval instead of waiting for a pause.
	if (!timer) {
		timer = window.setTimeout(function () {
			timer = null;
			if (queued !== null && finalHtml === null) render(queued, false);
		}, INTERVAL_MS);
	}
}

function resolveVars(text, css) {
	for (var pass = 0; pass < 4 && text.indexOf("var(") !== -1; pass++) {
		text = text.replace(VAR_RE, function (_m, name, fallback) {
			var value = css.getPropertyValue(name).trim();
			return value || (fallback ? fallback.trim() : "");
		});
	}
	return text;
}

// A standalone SVG: CSS variables resolved against the live tokens and the
// widget's own <style> blocks inlined, so it renders the same outside the frame.
function serializeSvg(svg) {
	var css = window.getComputedStyle(document.documentElement);
	var clone = svg.cloneNode(true);
	var nodes = [clone].concat(Array.prototype.slice.call(clone.querySelectorAll("*")));
	for (var i = 0; i < nodes.length; i++) {
		var node = nodes[i];
		for (var j = 0; j < node.attributes.length; j++) {
			var a = node.attributes[j];
			if (a.value.indexOf("var(") !== -1) node.setAttributeNS(a.namespaceURI, a.name, resolveVars(a.value, css));
		}
		if (node.localName === "style") node.textContent = resolveVars(node.textContent, css);
	}
	var sheets = root.querySelectorAll("style");
	var cssText = "";
	for (var k = 0; k < sheets.length; k++) {
		if (!sheets[k].closest("svg")) cssText += resolveVars(sheets[k].textContent, css) + "\\n";
	}
	if (cssText) {
		var style = document.createElementNS(SVG_NS, "style");
		style.textContent = cssText;
		clone.insertBefore(style, clone.firstChild);
	}
	clone.setAttribute("xmlns", SVG_NS);
	if (clone.querySelector("[href], use, image")) {
		clone.setAttributeNS("http://www.w3.org/2000/xmlns/", "xmlns:xlink", "http://www.w3.org/1999/xlink");
	}
	return new window.XMLSerializer().serializeToString(clone);
}

function showError(text) {
	errorEl.textContent = text || "The widget could not be rendered.";
	errorEl.hidden = false;
	reportSize();
}

function resultText(result) {
	return ((result && result.content) || []).map(function (c) { return c.text || ""; }).join("\\n");
}

window.addEventListener("message", function (event) {
	if (event.source !== window.parent) return;
	var msg = event.data;
	if (msg && msg.type === EXPORT_REQUEST && typeof msg.id === "number") {
		var svg = topSvgs()[typeof msg.index === "number" ? msg.index : 0];
		post({ type: EXPORT_RESPONSE, id: msg.id, svg: svg ? serializeSvg(svg) : null, title: title });
		return;
	}
	if (!msg || msg.jsonrpc !== "2.0") return;
	if (msg.id !== undefined && pending[msg.id] && !msg.method) {
		var p = pending[msg.id];
		delete pending[msg.id];
		if (msg.error) p.reject(msg.error); else p.resolve(msg.result);
		return;
	}
	var params = msg.params || {};
	if (msg.method === "ui/notifications/tool-input-partial") onArgs(params.arguments, false);
	else if (msg.method === "ui/notifications/tool-input") onArgs(params.arguments, true);
	else if (msg.method === "ui/notifications/tool-result") { if (params.isError) showError(resultText(params)); }
	else if (msg.method === "ui/notifications/host-context-changed") applyHostContext(params);
	else if (msg.method === "ui/resource-teardown" && msg.id !== undefined) post({ jsonrpc: "2.0", id: msg.id, result: {} });
	else if (msg.id !== undefined && msg.method) post({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
});

if (typeof window.ResizeObserver === "function") {
	new window.ResizeObserver(function () { reportSize(); }).observe(document.body);
}

request("ui/initialize", {
	protocolVersion: "2026-01-26",
	appInfo: { name: "bound-visualizer", version: "1.0.0" },
	appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] }
}).then(function (result) {
	applyHostContext(result && result.hostContext);
	notify("ui/notifications/initialized", {});
	reportSize();
}, function () {
	notify("ui/notifications/initialized", {});
});
`;

/** Bound's palette, mirrored from the web UI root tokens. */
const TOKENS = `:root {
	color-scheme: light;
	--paper: #EFEAE0;
	--paper-2: #E8E2D5;
	--paper-3: #DFD8C7;
	--rule: #1A1814;
	--rule-soft: rgba(26,24,20,0.18);
	--rule-faint: rgba(26,24,20,0.08);
	--ink: #1A1814;
	--ink-2: #3A342B;
	--ink-3: #6B6558;
	--ink-4: #9A937F;
	--accent: #C8331C;
	--accent-wash: rgba(200,51,28,0.08);
	--line-G: #D9861A;
	--line-M: #C8331C;
	--line-H: #7D8B93;
	--line-T: #1E7FA8;
	--line-C: #2E7D47;
	--line-Y: #A8885A;
	--line-Z: #6B5BB3;
	--line-N: #0E8E83;
	--line-F: #8B5E34;
	--line-E: #9B2A6E;
	--ok: #2E7D47;
	--warn: #C37A0F;
	--err: #B82817;
	--font-display: "Space Grotesk", "Helvetica Neue", Helvetica, Arial, sans-serif;
	--font-body: "Space Grotesk", "Helvetica Neue", Helvetica, Arial, sans-serif;
	--font-mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace;
}`;

/** The `ui://bound-visualizer/widget.html` document. */
export const VISUALIZER_WIDGET_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>bound-visualizer</title>
<style>
${TOKENS}
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; background: var(--paper); color: var(--ink); font-family: var(--font-body); font-size: 14px; line-height: 1.45; }
#bv-title { margin: 0; padding: 10px 14px 0; font-family: var(--font-display); font-size: 11px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink-3); }
#bv-title[hidden], #bv-error[hidden] { display: none; }
#bv-root { padding: 10px 14px 14px; overflow-x: auto; }
#bv-root svg { max-width: 100%; height: auto; }
#bv-error { margin: 0 14px 14px; padding: 8px 10px; border: 1px solid var(--err); color: var(--err); font-size: 12px; }
</style>
</head>
<body>
<h1 id="bv-title" hidden></h1>
<main id="bv-root"></main>
<div id="bv-error" role="alert" hidden></div>
<script>
(function (window, document) {
${VISUALIZER_WIDGET_RUNTIME}
})(window, document);
</script>
</body>
</html>
`;
