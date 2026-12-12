/**
 * Dependency-free HTML → Markdown and HTML → plain-text extraction for the
 * `web_fetch` tool. Lenient by design: real pages are malformed often enough
 * that a forgiving tokenizer over the tag stream beats a strict DOM parse for
 * "give the model the readable content of this page".
 */

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	laquo: "«",
	raquo: "»",
	copy: "©",
	reg: "®",
	trade: "™",
	middot: "·",
	bull: "•",
	times: "×",
	divide: "÷",
	deg: "°",
	euro: "€",
	pound: "£",
	yen: "¥",
	cent: "¢",
	sect: "§",
	para: "¶",
	shy: "",
	zwj: "",
	zwnj: "",
};

/** Decode named and numeric character references; unknown ones stay verbatim. */
export function decodeHtmlEntities(text: string): string {
	return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (entity, token: string) => {
		if (token.startsWith("#")) {
			const code =
				token[1] === "x" || token[1] === "X"
					? Number.parseInt(token.slice(2), 16)
					: Number(token.slice(1));
			return Number.isFinite(code) &&
				code > 0 &&
				code <= 0x10ffff &&
				!(code >= 0xd800 && code <= 0xdfff)
				? String.fromCodePoint(code)
				: entity;
		}
		return NAMED_ENTITIES[token.toLowerCase()] ?? entity;
	});
}

/** Elements whose content is never readable page text. */
const DROPPED_ELEMENTS = [
	"script",
	"style",
	"noscript",
	"template",
	"svg",
	"canvas",
	"iframe",
	"object",
	"head",
	"select",
	"button",
];

/** Elements that start and end a block of text. */
const BLOCK_ELEMENTS = new Set([
	"address",
	"article",
	"aside",
	"body",
	"blockquote",
	"dd",
	"details",
	"dialog",
	"div",
	"dl",
	"dt",
	"fieldset",
	"figcaption",
	"figure",
	"footer",
	"form",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"header",
	"hr",
	"html",
	"li",
	"main",
	"nav",
	"ol",
	"p",
	"pre",
	"section",
	"summary",
	"table",
	"tbody",
	"thead",
	"tfoot",
	"tr",
	"ul",
]);

interface Token {
	kind: "text" | "open" | "close";
	/** Lower-cased tag name for open/close tokens. */
	name: string;
	/** Raw text (text tokens) or raw attribute source (open tokens). */
	value: string;
	selfClosing: boolean;
}

/** Remove comments, doctype, CDATA, and every dropped element with its content. */
function stripNonContent(html: string): string {
	let out = html
		.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
		.replace(/<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/g, "")
		.replace(/<![^>]*>/g, "")
		.replace(/<\?[\s\S]*?(?:\?>|$)/g, "");
	for (const name of DROPPED_ELEMENTS) {
		out = out.replace(new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?(?:</${name}\\s*>|$)`, "gi"), " ");
		out = out.replace(new RegExp(`<${name}\\b[^>]*/>`, "gi"), " ");
	}
	return out;
}

function tokenize(html: string): Token[] {
	const tokens: Token[] = [];
	const tagPattern = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
	let last = 0;
	for (const match of html.matchAll(tagPattern)) {
		const index = match.index ?? 0;
		if (index > last) {
			tokens.push({ kind: "text", name: "", value: html.slice(last, index), selfClosing: false });
		}
		const [, slash, rawName, attrs] = match;
		tokens.push({
			kind: slash ? "close" : "open",
			name: rawName.toLowerCase(),
			value: attrs ?? "",
			selfClosing: /\/\s*$/.test(attrs ?? ""),
		});
		last = index + match[0].length;
	}
	if (last < html.length) {
		tokens.push({ kind: "text", name: "", value: html.slice(last), selfClosing: false });
	}
	return tokens;
}

function attribute(attrs: string, name: string): string | null {
	const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
	const match = attrs.match(pattern);
	if (!match) return null;
	return decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? "");
}

function resolveHref(href: string, base: URL | undefined): string {
	const trimmed = href.trim();
	if (!base) return trimmed;
	try {
		return new URL(trimmed, base).href;
	} catch {
		return trimmed;
	}
}

/** Links whose target could execute or exfiltrate rather than navigate. */
function isUnsafeHref(href: string): boolean {
	return /^\s*(?:javascript|vbscript|data):/i.test(href);
}

/** Collapse runs of whitespace inside inline text. */
function collapseInline(text: string): string {
	return text.replace(/[ \t\r\n\f\v]+/g, " ");
}

/** Tidy block spacing: trim line ends, at most one blank line between blocks. */
function tidyBlocks(text: string): string {
	return text
		.split("\n")
		.map((line) => line.replace(/[ \t]+$/g, ""))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** The page `<title>`, when present. */
export function extractHtmlTitle(html: string): string | null {
	const match = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
	if (!match) return null;
	const text = tokenize(match[1])
		.filter((t) => t.kind === "text")
		.map((t) => t.value)
		.join("");
	const title = collapseInline(decodeHtmlEntities(text)).trim();
	return title || null;
}

/** Escape Markdown control characters that would otherwise restyle plain text. */
function escapeMarkdownText(text: string): string {
	return text.replace(/([\\`*_[\]])/g, "\\$1");
}

interface ListFrame {
	ordered: boolean;
	index: number;
}

/**
 * Convert an HTML document to Markdown: headings, paragraphs, links (resolved
 * against `baseUrl`), images, emphasis, inline and fenced code, lists,
 * blockquotes, rules, and tables as pipe rows.
 */
export function htmlToMarkdown(html: string, baseUrl?: string): string {
	const base = baseUrl ? safeUrl(baseUrl) : undefined;
	const tokens = tokenize(stripNonContent(html));
	let out = "";
	const lists: ListFrame[] = [];
	const links: Array<{ href: string | null; start: number }> = [];
	let preDepth = 0;
	let quoteDepth = 0;
	let cellCount = 0;
	let headerRowPending = false;
	let rowIndex = 0;

	const linePrefix = (): string => "> ".repeat(quoteDepth);
	const ensureBlock = () => {
		if (out === "" || out.endsWith("\n\n")) return;
		out += out.endsWith("\n") ? `${linePrefix()}\n` : `\n${linePrefix()}\n`;
	};
	const ensureLine = () => {
		if (out === "" || out.endsWith("\n")) return;
		out += "\n";
	};
	const write = (text: string) => {
		if ((out === "" || out.endsWith("\n")) && quoteDepth > 0 && preDepth === 0) out += linePrefix();
		out += text;
	};

	for (const token of tokens) {
		if (token.kind === "text") {
			if (preDepth > 0) {
				out += decodeHtmlEntities(token.value);
				continue;
			}
			const text = collapseInline(decodeHtmlEntities(token.value));
			if (text.trim() === "") {
				if (text && !out.endsWith(" ") && !out.endsWith("\n") && out !== "") out += " ";
				continue;
			}
			const escaped = escapeMarkdownText(text);
			write(out.endsWith("\n") || out === "" ? escaped.trimStart() : escaped);
			continue;
		}

		const { name } = token;
		if (token.kind === "open") {
			switch (name) {
				case "h1":
				case "h2":
				case "h3":
				case "h4":
				case "h5":
				case "h6":
					ensureBlock();
					write(`${"#".repeat(Number(name[1]))} `);
					break;
				case "br":
					out += preDepth > 0 ? "\n" : `  \n${linePrefix()}`;
					break;
				case "hr":
					ensureBlock();
					write("---");
					ensureBlock();
					break;
				case "pre":
					ensureBlock();
					preDepth++;
					if (preDepth === 1) out += "```\n";
					break;
				case "code":
					if (preDepth === 0) write("`");
					break;
				case "strong":
				case "b":
					if (preDepth === 0) write("**");
					break;
				case "em":
				case "i":
					if (preDepth === 0) write("*");
					break;
				case "del":
				case "s":
					if (preDepth === 0) write("~~");
					break;
				case "a": {
					const href = attribute(token.value, "href");
					links.push({ href, start: out.length });
					if (href && !isUnsafeHref(href) && !href.startsWith("#")) write("[");
					break;
				}
				case "img": {
					const src = attribute(token.value, "src");
					if (src && !isUnsafeHref(src)) {
						const alt = attribute(token.value, "alt") ?? "";
						write(
							`![${escapeMarkdownText(collapseInline(alt).trim())}](${resolveHref(src, base)})`,
						);
					}
					break;
				}
				case "ul":
				case "ol":
					if (lists.length === 0) ensureBlock();
					else ensureLine();
					lists.push({ ordered: name === "ol", index: 0 });
					break;
				case "li": {
					ensureLine();
					const frame = lists.at(-1);
					const indent = "  ".repeat(Math.max(0, lists.length - 1));
					if (frame) frame.index++;
					write(`${indent}${frame?.ordered ? `${frame.index}.` : "-"} `);
					break;
				}
				case "blockquote":
					ensureBlock();
					quoteDepth++;
					break;
				case "table":
					ensureBlock();
					rowIndex = 0;
					break;
				case "tr":
					ensureLine();
					cellCount = 0;
					write("|");
					break;
				case "th":
				case "td":
					if (name === "th" && rowIndex === 0) headerRowPending = true;
					cellCount++;
					write(" ");
					break;
				default:
					if (BLOCK_ELEMENTS.has(name)) ensureBlock();
			}
			continue;
		}

		switch (name) {
			case "h1":
			case "h2":
			case "h3":
			case "h4":
			case "h5":
			case "h6":
			case "p":
				ensureBlock();
				break;
			case "pre":
				if (preDepth > 0) preDepth--;
				if (preDepth === 0) {
					ensureLine();
					out += "```";
					ensureBlock();
				}
				break;
			case "code":
				if (preDepth === 0) write("`");
				break;
			case "strong":
			case "b":
				if (preDepth === 0) write("**");
				break;
			case "em":
			case "i":
				if (preDepth === 0) write("*");
				break;
			case "del":
			case "s":
				if (preDepth === 0) write("~~");
				break;
			case "a": {
				const link = links.pop();
				if (link?.href && !isUnsafeHref(link.href) && !link.href.startsWith("#")) {
					const label = out.slice(link.start + 1).trim();
					if (label === "") {
						out = out.slice(0, link.start);
					} else {
						write(`](${resolveHref(link.href, base)})`);
					}
				}
				break;
			}
			case "ul":
			case "ol":
				lists.pop();
				if (lists.length === 0) ensureBlock();
				break;
			case "li":
				ensureLine();
				break;
			case "blockquote":
				if (quoteDepth > 0) quoteDepth--;
				ensureBlock();
				break;
			case "th":
			case "td":
				write(" |");
				break;
			case "tr":
				if (headerRowPending && cellCount > 0) {
					out += `\n|${" --- |".repeat(cellCount)}`;
					headerRowPending = false;
				}
				rowIndex++;
				ensureLine();
				break;
			case "table":
				ensureBlock();
				break;
			default:
				if (BLOCK_ELEMENTS.has(name)) ensureBlock();
		}
	}
	if (preDepth > 0) {
		ensureLine();
		out += "```";
	}
	return tidyBlocks(out);
}

/** Convert an HTML document to readable plain text, one block per paragraph. */
export function htmlToText(html: string): string {
	const tokens = tokenize(stripNonContent(html));
	let out = "";
	let preDepth = 0;
	for (const token of tokens) {
		if (token.kind === "text") {
			const decoded = decodeHtmlEntities(token.value);
			if (preDepth > 0) {
				out += decoded;
				continue;
			}
			const text = collapseInline(decoded);
			out += out.endsWith("\n") || out === "" ? text.trimStart() : text;
			continue;
		}
		if (token.name === "pre") preDepth += token.kind === "open" ? 1 : preDepth > 0 ? -1 : 0;
		if (token.name === "br") out += "\n";
		else if (token.name === "li") {
			if (token.kind === "open") out += out.endsWith("\n") || out === "" ? "- " : "\n- ";
			else if (!out.endsWith("\n")) out += "\n";
		} else if (token.name === "td" || token.name === "th")
			out += token.kind === "close" ? "\t" : "";
		else if (BLOCK_ELEMENTS.has(token.name)) out += out.endsWith("\n\n") ? "" : "\n\n";
	}
	return tidyBlocks(out);
}

function safeUrl(value: string): URL | undefined {
	try {
		return new URL(value);
	} catch {
		return undefined;
	}
}
