// Client-side Mermaid diagram rendering (#632).
//
// The markdown layer (lib/markdown.ts) carves `mermaid`-fenced code blocks out
// of the syntax-highlight path and emits a `<pre class="mermaid">` carrier whose
// text content is the raw diagram source. This module turns those carriers into
// rendered SVG after the HTML has been injected into the DOM via `{@html}`.
//
// Mermaid is dynamically imported on first use so its (substantial) bundle stays
// out of the initial page load — a conversation with no diagrams never pays for
// it. It is initialized once with `securityLevel: "strict"`, which makes mermaid
// sanitize its own SVG output (strips scripts, disables click bindings). The
// rendered SVG still passes through a local DOMPurify pass (#636) and is
// inserted as a DOM fragment, never through `innerHTML`, so a mermaid sanitizer
// regression cannot reach the page. The theme is `base` fed from the
// paper-and-ink design tokens.
//
// Everything rendered stays INSIDE the carrier `<pre>`: `{@html}` owns the
// carrier node itself, so replacing or wrapping it would desync Svelte's
// bookkeeping on the next content update.

import createDOMPurify from "dompurify";
import { copyText } from "./clipboard";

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

const defaultLoader: MermaidLoader = async () => (await import("mermaid")).default;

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

/**
 * Sanitize mermaid's SVG with DOMPurify bound to the block's own window and
 * return it as a fragment of that document (#636). `foreignObject` and
 * `dominant-baseline` are mermaid's label plumbing; `foreignObject` is an
 * HTML integration point so its HTML labels survive the SVG namespace.
 */
function sanitizeSvg(block: HTMLElement, svg: string): DocumentFragment {
	const view = block.ownerDocument.defaultView;
	if (!view) return block.ownerDocument.createDocumentFragment();
	const purify = createDOMPurify(view as unknown as Parameters<typeof createDOMPurify>[0]);
	return purify.sanitize(svg, {
		RETURN_DOM_FRAGMENT: true,
		ADD_TAGS: ["foreignobject"],
		ADD_ATTR: ["dominant-baseline"],
		HTML_INTEGRATION_POINTS: { foreignobject: true },
	}) as DocumentFragment;
}

/** Replace a carrier's source text with the diagram, a toolbar, and the hidden source. */
function mountDiagram(block: HTMLElement, svg: string, source: string): void {
	const doc = block.ownerDocument;
	const fragment = sanitizeSvg(block, svg);
	block.textContent = "";
	const diagram = doc.createElement("div");
	diagram.className = "mermaid-diagram";
	diagram.replaceChildren(fragment);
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
			mountDiagram(block, svg, source);
			block.classList.add("mermaid-rendered");
		} catch (err) {
			// Mermaid leaves a stray error SVG in <body> on failure; drop it.
			block.ownerDocument.getElementById(`d${id}`)?.remove();
			markError(block, err);
		}
	}
}
