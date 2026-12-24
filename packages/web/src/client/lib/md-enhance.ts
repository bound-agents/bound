/**
 * Post-render enhancement for markdown injected with `{@html}`: copy buttons
 * on fenced code blocks (#631) and Mermaid diagrams (#632).
 *
 * Buttons are appended INSIDE each `<pre>` (never wrapping it): `{@html}`
 * tracks the top-level nodes it inserted, so restructuring them would leave
 * orphans behind on the next update.
 */

import { COPIED_FEEDBACK_MS, copyText } from "./clipboard";
import { type MermaidLoader, renderDiagrams } from "./mermaid";
import { bindMarkdownImages } from "./remote-image";

type Copier = (text: string) => Promise<boolean>;

/** The code text of a rendered fence, excluding any injected controls. */
export function codeTextOf(pre: HTMLElement): string {
	const code = pre.querySelector("code");
	return (code ?? pre).textContent ?? "";
}

/** Add one copy button to every fenced code block under `node` that lacks one. */
export function addCodeCopyButtons(node: HTMLElement, copy: Copier = (t) => copyText(t)): number {
	const pres = node.querySelectorAll<HTMLElement>("pre:not(.mermaid):not([data-copy-ready])");
	let added = 0;
	for (const pre of pres) {
		if (!pre.querySelector("code")) continue;
		pre.setAttribute("data-copy-ready", "");
		pre.classList.add("md-code-block");
		const doc = pre.ownerDocument;
		const btn = doc.createElement("button");
		btn.type = "button";
		btn.className = "md-code-copy";
		btn.textContent = "Copy";
		btn.setAttribute("aria-label", "Copy code");
		btn.addEventListener("click", (event) => {
			event.stopPropagation();
			void copy(codeTextOf(pre)).then((ok) => {
				btn.textContent = ok ? "Copied" : "Copy failed";
				btn.toggleAttribute("data-copied", ok);
				setTimeout(() => {
					btn.textContent = "Copy";
					btn.removeAttribute("data-copied");
				}, COPIED_FEEDBACK_MS);
			});
		});
		pre.append(btn);
		added++;
	}
	return added;
}

export interface EnhanceOptions {
	copy?: Copier;
	loadMermaid?: MermaidLoader;
}

/** Run every enhancement over `node`. */
export async function enhanceRenderedMarkdown(
	node: HTMLElement,
	options: EnhanceOptions = {},
): Promise<void> {
	bindMarkdownImages(node);
	addCodeCopyButtons(node, options.copy);
	await renderDiagrams(node, options.loadMermaid);
}

/**
 * Svelte action for containers that render markdown via `{@html}`. Pass the
 * rendered-HTML string as the parameter so enhancements re-run whenever the
 * content changes.
 *
 * ```svelte
 * <div class="md-content" use:enhanceMarkdown={html}>{@html html}</div>
 * ```
 */
export function enhanceMarkdown(node: HTMLElement, _html?: unknown) {
	void enhanceRenderedMarkdown(node);
	return {
		update() {
			void enhanceRenderedMarkdown(node);
		},
	};
}
