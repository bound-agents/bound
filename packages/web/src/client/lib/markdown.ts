import { hasTruncationMarker, syntaxTransformer } from "@bound/shared/syntax";
import DOMPurify from "dompurify";
import { Marked, type Tokens } from "marked";
import { markedHighlight } from "marked-highlight";
import { prepareMarkdownImages } from "./remote-image";
import { getHighlighter, normalizeLang, SYNTAX_THEME } from "./syntax-highlighter";

type Sanitizer = (html: string) => string;

// DOMPurify configuration:
// ADD_ATTR: ['style'] — preserves Shiki inline color attributes on code tokens.
// ADD_TAGS: ['details', 'summary'] — preserves thinking block disclosure widgets.
const DOMPURIFY_CONFIG = {
	ADD_ATTR: ["style"],
	ADD_TAGS: ["details", "summary"],
};

const MARKDOWN_CONFIG = {
	...DOMPURIFY_CONFIG,
	FORBID_TAGS: ["noscript", "style", "form", "button", "select", "textarea"],
	ADD_FORBID_CONTENTS: ["noscript", "style"],
	FORBID_ATTR: ["data-bound-remote-image", "form", "formaction"],
};

const MARKDOWN_FRAGMENT_CONFIG = { ...MARKDOWN_CONFIG, RETURN_DOM_FRAGMENT: true } as const;

type MarkdownSanitizer = (
	html: string,
	config: typeof MARKDOWN_FRAGMENT_CONFIG,
) => string | DocumentFragment;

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
		transformers: [syntaxTransformer()],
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
			// Leave an untagged fence plain unless it contains a clip marker.
			if (!lang && !hasTruncationMarker(code)) return code;
			// Mermaid blocks are rendered as diagrams, not syntax-highlighted —
			// pass the source through untouched (the code renderer below emits the
			// carrier). Skips a pointless Shiki pass on every diagram.
			if (lang === "mermaid") {
				return code;
			}
			// Sanitize once after parsing the complete Markdown document.
			return highlightCode(code, lang, (html) => html);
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

function sanitizeMarkdown(html: string, sanitize?: MarkdownSanitizer, doc?: Document): string {
	const sanitized = sanitize
		? sanitize(html, MARKDOWN_FRAGMENT_CONFIG)
		: DOMPurify.sanitize(html, MARKDOWN_FRAGMENT_CONFIG);
	if (!doc) {
		if (typeof sanitized === "string") return sanitized;
		doc = sanitized.ownerDocument;
	}
	const template = doc.createElement("template");
	// Move the inert fragment intact for image preparation. Only test overrides
	// can return a string; Svelte receives the serialization after preparation.
	if (typeof sanitized === "string") template.innerHTML = sanitized;
	else template.content.append(sanitized);
	for (const input of template.content.querySelectorAll("input")) {
		if (
			input.parentElement?.localName !== "li" ||
			input.getAttribute("type")?.toLowerCase() !== "checkbox" ||
			!input.hasAttribute("disabled")
		) {
			input.remove();
			continue;
		}
		// Rebuild the inert checkbox; never retain attributes from raw HTML.
		const checkbox = doc.createElement("input");
		checkbox.type = "checkbox";
		checkbox.disabled = true;
		checkbox.toggleAttribute("checked", input.hasAttribute("checked"));
		input.replaceWith(checkbox);
	}
	prepareMarkdownImages(template.content, doc);
	for (const anchor of template.content.querySelectorAll("a[href]")) {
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
 * @param sanitize Optional test sanitizer. Browser rendering uses a DOMPurify fragment.
 * @param doc Document used to prepare image and link nodes. Defaults to the global document.
 */
export async function renderMarkdown(
	content: string,
	sanitize?: MarkdownSanitizer,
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

	return sanitizeMarkdown(htmlParts.join(""), sanitize, doc);
}
