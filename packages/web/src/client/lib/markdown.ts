import { heredocTransformer, truncationMarkerTransformer } from "@bound/shared/syntax";
import DOMPurify from "dompurify";
import { Marked, type Tokens } from "marked";
import { markedHighlight } from "marked-highlight";
import { getHighlighter, normalizeLang, SYNTAX_THEME } from "./syntax-highlighter";

type Sanitizer = (html: string) => string;

// DOMPurify configuration:
// ADD_ATTR: ['style'] — preserves Shiki inline color attributes on code tokens.
// ADD_TAGS: ['details', 'summary'] — preserves thinking block disclosure widgets.
const DOMPURIFY_CONFIG = {
	ADD_ATTR: ["style"],
	ADD_TAGS: ["details", "summary"],
};

// Default sanitizer uses DOMPurify directly — works in the browser where
// window/document are available. Tests can inject a custom sanitizer.
const browserSanitize: Sanitizer = (html) => DOMPurify.sanitize(html, DOMPURIFY_CONFIG);

/**
 * Highlights a code string with Shiki (Tokyo Night theme).
 * Falls back to plaintext for unsupported languages.
 * Output is sanitized with DOMPurify for safe {@html} injection.
 *
 * Backed by a browser-only Shiki singleton so the UI never pulls server-side
 * native code intelligence into its production bundle.
 *
 * @param code The source code string to highlight.
 * @param lang The language identifier (e.g., "typescript", "python").
 * @param sanitize Optional sanitizer override. Defaults to DOMPurify (browser).
 *   Pass a custom sanitizer when calling from test environments.
 * @returns Sanitized HTML string with syntax highlighting.
 */
export async function highlightCode(
	code: string,
	lang: string,
	sanitize: Sanitizer = browserSanitize,
): Promise<string> {
	const highlighter = await getHighlighter();
	const html = highlighter.codeToHtml(code, {
		lang: normalizeLang(lang),
		theme: SYNTAX_THEME,
		transformers: [heredocTransformer(), truncationMarkerTransformer()],
	});
	// Sanitize with DOMPurify for safe {@html} injection.
	// Preserves Shiki inline color attributes on code tokens.
	return sanitize(html);
}

// Escape a raw string for safe embedding as the text content of an element.
function escapeHtmlText(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Marked instance configured with:
//   markedHighlight — delegates fenced code blocks to the shared Shiki singleton.
//   custom code renderer — carves `mermaid` fences out of the highlight path and
//     emits a `<pre class="mermaid">` carrier holding the raw source. The diagram
//     itself is rendered client-side from that carrier (see lib/mermaid.ts); the
//     source is escaped so it survives DOMPurify and round-trips via textContent.
const markedInstance = new Marked(
	markedHighlight({
		async: true,
		highlight: async (code: string, lang: string): Promise<string> => {
			// No language specified: return the original code so marked-highlight
			// leaves the token unmodified and renders a plain <pre><code> block.
			// Returning "" would replace the code content with nothing (empty block).
			if (!lang) {
				return code;
			}
			// Mermaid blocks are rendered as diagrams, not syntax-highlighted —
			// pass the source through untouched (the code renderer below emits the
			// carrier). Skips a pointless Shiki pass on every diagram.
			if (lang === "mermaid") {
				return code;
			}
			const highlighter = await getHighlighter();
			return highlighter.codeToHtml(code, {
				lang: normalizeLang(lang),
				theme: SYNTAX_THEME,
				transformers: [heredocTransformer()],
			});
		},
	}),
	{
		renderer: {
			code({ text, lang }: Tokens.Code): string | false {
				if ((lang ?? "").trim().toLowerCase() === "mermaid") {
					return `<pre class="mermaid">${escapeHtmlText(text)}</pre>`;
				}
				// Fall through to marked-highlight's renderer for every other fence.
				return false;
			},
		},
	},
);

export type TextSegment = { kind: "text"; text: string };
export type ThinkingSegment = { kind: "thinking"; text: string };
export type Segment = TextSegment | ThinkingSegment;

/**
 * Splits a message string on `<thinking>...</thinking>` occurrences.
 * Returns an ordered array of TextSegment and ThinkingSegment objects so
 * each can be rendered appropriately by renderMarkdown.
 */
export function splitOnThinkingBlocks(content: string): Segment[] {
	const segments: Segment[] = [];
	const regex = /<thinking>([\s\S]*?)<\/thinking>/gi;
	let lastIndex = 0;
	let match: RegExpExecArray | null;

	// biome-ignore lint/suspicious/noAssignInExpressions: standard exec-loop pattern
	while ((match = regex.exec(content)) !== null) {
		if (match.index > lastIndex) {
			segments.push({
				kind: "text",
				text: content.slice(lastIndex, match.index),
			});
		}
		segments.push({ kind: "thinking", text: match[1] });
		lastIndex = regex.lastIndex;
	}

	if (lastIndex < content.length) {
		segments.push({ kind: "text", text: content.slice(lastIndex) });
	}

	return segments;
}

/**
 * Make every link in sanitized message HTML open in a new tab (#591), same-origin
 * and external alike, so following a link never navigates the chat away.
 * DOMPurify strips `target`, so this runs on its output. Parsing into an inert
 * `<template>` executes nothing. Without a DOM (unit tests with a passthrough
 * sanitizer) the HTML is returned unchanged.
 */
export function openLinksInNewTab(
	html: string,
	doc: Document | undefined = globalThis.document,
): string {
	if (!doc || !html.includes("<a")) return html;
	const template = doc.createElement("template");
	template.innerHTML = html;
	const anchors = template.content.querySelectorAll("a[href]");
	if (anchors.length === 0) return html;
	for (const anchor of anchors) {
		anchor.setAttribute("target", "_blank");
		anchor.setAttribute("rel", "noopener noreferrer");
	}
	return template.innerHTML;
}

/**
 * Renders a markdown string (optionally containing `<thinking>...</thinking>`
 * blocks) to sanitized HTML safe for injection via Svelte `{@html}`.
 *
 * - Thinking blocks are wrapped in `<details class="thinking-block"><summary>Thinking...</summary>`.
 * - Fenced code blocks are syntax-highlighted by the browser Shiki singleton (tokyo-night theme).
 * - All output is sanitized by DOMPurify with Shiki style attributes and
 *   details/summary tags explicitly allowed.
 * - Every link opens in a new tab (`target="_blank" rel="noopener noreferrer"`).
 *
 * @param content  Raw message string (may contain markdown and thinking blocks).
 * @param sanitize Optional sanitizer override. Defaults to DOMPurify (browser).
 *   Pass a custom sanitizer when calling from test environments where DOMPurify
 *   requires an explicit DOM window.
 * @param doc Document used to rewrite links. Defaults to the global document.
 */
export async function renderMarkdown(
	content: string,
	sanitize: Sanitizer = browserSanitize,
	doc: Document | undefined = globalThis.document,
): Promise<string> {
	const segments = splitOnThinkingBlocks(content);

	const htmlParts = await Promise.all(
		segments.map(async (segment) => {
			let innerHtml = await markedInstance.parse(segment.text);
			// Wrap tables in a div for horizontal scrolling support
			innerHtml = innerHtml.replace(/<table>/g, '<div class="table-wrap"><table>');
			innerHtml = innerHtml.replace(/<\/table>/g, "</table></div>");
			if (segment.kind === "thinking") {
				return `<details class="thinking-block"><summary>Thinking...</summary>${innerHtml}</details>`;
			}
			return innerHtml;
		}),
	);

	return openLinksInNewTab(sanitize(htmlParts.join("")), doc);
}
