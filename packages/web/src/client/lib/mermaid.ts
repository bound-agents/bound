// Client-side Mermaid diagram rendering (#632).
//
// The markdown layer (lib/markdown.ts) carves `mermaid`-fenced code blocks out
// of the syntax-highlight path and emits a `<pre class="mermaid">` carrier whose
// text content is the raw diagram source. This module turns those carriers into
// rendered SVG after the HTML has been injected into the DOM via `{@html}`.
//
// A lazy, network-restricted renderer document owns Mermaid's measurement DOM.
// Only sanitized SVG crosses into the SPA. The theme uses paper-and-ink tokens.
//
// Everything rendered stays INSIDE the carrier `<pre>`: `{@html}` owns the
// carrier node itself, so replacing or wrapping it would desync Svelte's
// bookkeeping on the next content update.

import createDOMPurify from "dompurify";
import { copyText } from "./clipboard";
import {
	isLocalFragment,
	safePresentationValue,
	sanitizeDiagramStylesheet,
	sanitizeInlineStyle,
} from "./mermaid-css";
import { bindMarkdownImages, remoteImagePlaceholder, remoteImageUrl } from "./remote-image";

interface MermaidRenderer {
	initialize(config: Record<string, unknown>): void;
	render(id: string, source: string): Promise<{ svg: string }>;
}

export type MermaidLoader = () => Promise<MermaidRenderer>;

let mermaidPromise: Promise<MermaidRenderer> | null = null;
let diagramCounter = 0;

/** Read a design token off :root, falling back when unset (tests, early paint). */
function token(name: string, fallback: string): string {
	try {
		const value = globalThis
			.getComputedStyle?.(globalThis.document.documentElement)
			.getPropertyValue(name)
			.trim();
		return value || fallback;
	} catch {
		return fallback;
	}
}

/** Mermaid `base`-theme variables mapped from the Tokyo Metro paper-and-ink tokens. */
export function mermaidThemeVariables(): Record<string, string> {
	const paper = token("--paper", "#f6f2e9");
	const paper2 = token("--paper-2", "#efe9dc");
	const ink = token("--ink", "#1a1814");
	const ink3 = token("--ink-3", "#5c564c");
	const rule = token("--rule-soft", "#c9c0ae");
	const accent = token("--accent", "#c8102e");
	return {
		background: paper,
		primaryColor: paper2,
		primaryTextColor: ink,
		primaryBorderColor: ink,
		secondaryColor: paper,
		tertiaryColor: paper,
		lineColor: ink3,
		textColor: ink,
		mainBkg: paper2,
		nodeBorder: ink,
		clusterBkg: paper,
		clusterBorder: rule,
		edgeLabelBackground: paper,
		noteBkgColor: paper,
		noteBorderColor: accent,
		actorBorder: ink,
		actorBkg: paper2,
		signalColor: ink,
		fontFamily: token("--font-body", "inherit"),
	};
}

const defaultLoader: MermaidLoader = () =>
	new Promise((resolve, reject) => {
		const frame = document.createElement("iframe");
		frame.src = "/mermaid-renderer.html";
		frame.title = "Diagram renderer";
		frame.setAttribute("aria-hidden", "true");
		frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
		frame.tabIndex = -1;
		frame.style.cssText =
			"position:absolute;visibility:hidden;pointer-events:none;border:0;width:100%;height:0";
		const fail = () => {
			frame.remove();
			reject(new Error("Diagram renderer did not load"));
		};
		frame.addEventListener("error", fail, { once: true });
		frame.addEventListener(
			"load",
			() => {
				try {
					const renderer = (
						frame.contentWindow as (Window & { boundMermaid?: MermaidRenderer }) | null
					)?.boundMermaid;
					if (renderer) resolve(renderer);
					else fail();
				} catch {
					fail();
				}
			},
			{ once: true },
		);
		document.body.append(frame);
	});

function getMermaid(loader: MermaidLoader): Promise<MermaidRenderer> {
	if (loader !== defaultLoader) {
		return loader().then((m) => {
			initialize(m);
			return m;
		});
	}
	if (!mermaidPromise) {
		mermaidPromise = loader().then((m) => {
			initialize(m);
			return m;
		});
		// A failed import (offline) must not poison every later attempt.
		mermaidPromise.catch(() => {
			mermaidPromise = null;
		});
	}
	return mermaidPromise;
}

function initialize(m: MermaidRenderer): void {
	m.initialize({
		startOnLoad: false,
		securityLevel: "strict",
		suppressErrorRendering: true,
		theme: "base",
		themeVariables: mermaidThemeVariables(),
		fontFamily: "inherit",
	});
}

function button(doc: Document, action: string, label: string): HTMLButtonElement {
	const btn = doc.createElement("button");
	btn.type = "button";
	btn.className = "mermaid-action";
	btn.dataset.mermaidAction = action;
	btn.textContent = label;
	btn.setAttribute("aria-label", action === "copy" ? "Copy diagram source" : label);
	return btn;
}

// Preserve Mermaid's SVG presentation attributes and foreignObject label plumbing.
const PRESENTATION_URL_ATTRS = new Set([
	"clip-path",
	"cursor",
	"fill",
	"filter",
	"marker",
	"marker-end",
	"marker-mid",
	"marker-start",
	"mask",
	"stroke",
	"color-profile",
]);

function sanitizeSvg(
	block: HTMLElement,
	svg: string,
	scope: string,
	placeholders: Map<string, URL>,
): DocumentFragment {
	const doc = block.ownerDocument;
	const view = doc.defaultView;
	if (!view) return doc.createDocumentFragment();
	const purify = createDOMPurify(view as unknown as Parameters<typeof createDOMPurify>[0]);
	const fragment = purify.sanitize(svg, {
		RETURN_DOM_FRAGMENT: true,
		ADD_TAGS: ["foreignobject"],
		ADD_ATTR: ["dominant-baseline"],
		HTML_INTEGRATION_POINTS: { foreignobject: true },
		FORBID_TAGS: [
			"animate",
			"animatecolor",
			"animatemotion",
			"animatetransform",
			"set",
			"audio",
			"video",
			"source",
			"picture",
			"track",
			"form",
			"button",
			"input",
			"textarea",
			"select",
			"noscript",
			"template",
		],
		ADD_FORBID_CONTENTS: ["noscript", "template"],
		FORBID_ATTR: [
			"srcset",
			"background",
			"poster",
			"ping",
			"form",
			"formaction",
			"xml:base",
			"data-bound-remote-image",
		],
	});
	for (const element of fragment.querySelectorAll("*")) {
		if (element.localName === "image" || element.localName === "img") {
			const src =
				element.getAttribute("href") ??
				element.getAttribute("xlink:href") ??
				element.getAttribute("src");
			const url = src ? remoteImageUrl(src, doc) : null;
			if (url) placeholders.set(url.href, url);
			element.remove();
			continue;
		}
		if (element.localName === "feImage") {
			element.remove();
			continue;
		}
		for (const { name, value } of Array.from(element.attributes)) {
			const key = name.toLowerCase();
			if (key === "style") {
				const safe = sanitizeInlineStyle(doc, value);
				if (safe) element.setAttribute(name, safe);
				else element.removeAttribute(name);
			} else if (
				key === "src" ||
				((key === "href" || key === "xlink:href") && !isLocalFragment(value)) ||
				(PRESENTATION_URL_ATTRS.has(key) && !safePresentationValue(value))
			) {
				element.removeAttribute(name);
			}
		}
		if (element.localName === "style") {
			element.textContent = sanitizeDiagramStylesheet(view, element.textContent ?? "", scope);
		}
	}
	return fragment;
}

/** Replace a carrier's source text with the diagram, a toolbar, and the hidden source. */
function mountDiagram(block: HTMLElement, svg: string, source: string, id: string): void {
	const doc = block.ownerDocument;
	const diagram = doc.createElement("div");
	diagram.id = `${id}-scope`;
	diagram.className = "mermaid-diagram";
	const placeholders = new Map<string, URL>();
	const fragment = sanitizeSvg(block, svg, diagram.id, placeholders);
	block.textContent = "";
	diagram.append(fragment);
	for (const url of placeholders.values()) diagram.append(remoteImagePlaceholder(doc, url));
	bindMarkdownImages(diagram);
	const toolbar = doc.createElement("div");
	toolbar.className = "mermaid-toolbar";
	const toggle = button(doc, "toggle", "Source");
	toggle.setAttribute("aria-pressed", "false");
	const copy = button(doc, "copy", "Copy");
	toolbar.append(toggle, copy);
	const code = doc.createElement("code");
	code.className = "mermaid-source";
	code.textContent = source;
	code.hidden = true;
	block.append(toolbar, diagram, code);

	toggle.addEventListener("click", () => {
		const showSource = code.hidden;
		code.hidden = !showSource;
		diagram.hidden = showSource;
		toggle.textContent = showSource ? "Diagram" : "Source";
		toggle.setAttribute("aria-pressed", String(showSource));
	});
	copy.addEventListener("click", () => {
		void copyText(source).then((ok) => {
			copy.textContent = ok ? "Copied" : "Copy failed";
			setTimeout(() => {
				copy.textContent = "Copy";
			}, 1500);
		});
	});
}

/** Keep the raw source visible and add a compact parse-error note. */
function markError(block: HTMLElement, err: unknown): void {
	const message = err instanceof Error ? err.message : String(err ?? "Failed to render diagram");
	const firstLine = message.split("\n").find((l) => l.trim()) ?? "Failed to render diagram";
	block.classList.add("mermaid-error");
	block.setAttribute("title", message);
	const note = block.ownerDocument.createElement("span");
	note.className = "mermaid-error-note";
	note.textContent = `Diagram error: ${firstLine.slice(0, 160)}`;
	block.prepend(note);
}

/**
 * Render every not-yet-processed `<pre class="mermaid">` descendant of `node`.
 * Marks each block with `data-processed` so it is rendered at most once, and
 * re-runs cleanly when `{@html}` replaces the container's content with fresh
 * (unprocessed) carriers. `loader` is injectable for tests.
 */
export async function renderDiagrams(
	node: HTMLElement,
	loader: MermaidLoader = defaultLoader,
): Promise<void> {
	const blocks = node.querySelectorAll<HTMLElement>("pre.mermaid:not([data-processed])");
	if (blocks.length === 0) return;
	// Mark before the (async) import so a re-entrant call doesn't pick the same
	// blocks up twice.
	for (const block of blocks) block.setAttribute("data-processed", "true");

	let mermaid: MermaidRenderer;
	try {
		mermaid = await getMermaid(loader);
	} catch {
		// Dynamic import failed (offline, bundle error). Leave the source visible.
		return;
	}

	for (const block of blocks) {
		const source = block.textContent ?? "";
		if (!source.trim()) continue;
		const id = `mermaid-diagram-${diagramCounter++}`;
		try {
			const { svg } = await mermaid.render(id, source);
			mountDiagram(block, svg, source, id);
			block.classList.add("mermaid-rendered");
		} catch (err) {
			markError(block, err);
		}
	}
}
