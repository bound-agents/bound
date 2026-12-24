/**
 * Shared Shiki-based syntax highlighting.
 *
 * Owns the single source of truth for the language list, theme, and
 * highlighter singleton consumed by both the web UI (HTML output via
 * marked-highlight) and the TUI (token output rendered as Ink <Text>
 * elements).
 *
 * Why a singleton: createHighlighter() loads WASM (Oniguruma) plus the
 * grammars and theme — it is async and expensive. We do it once per
 * process. The web UI awaits getHighlighter() lazily on first render.
 * The TUI starts it lazily too (#668): the first highlightToTokens() call
 * for a real language kicks off init and returns uncolored tokens, and
 * onHighlighterReady() listeners repaint once the grammars land. Views that
 * never show code (thread picker, plain-text chat) never load Oniguruma.
 *
 * Why these langs: matches what we tag fenced code blocks with in
 * practice (see docs/, agent prompts, and the kinds of files boundless
 * reads/writes most). Adding a new language is a one-line edit here
 * that flows to both surfaces.
 */

import {
	type BundledLanguage,
	type BundledTheme,
	createHighlighter,
	type GrammarState,
	type Highlighter,
	type ShikiTransformer,
	type ThemedToken,
} from "shiki";

/**
 * Languages bundled into the highlighter. Both web and TUI fall back
 * to "plaintext" when a fence's lang tag is unknown or absent.
 * "plaintext" is shiki's special pass-through language and doesn't
 * need to be loaded — it's not part of `BundledLanguage`.
 */
export const SYNTAX_LANGS: readonly BundledLanguage[] = [
	"javascript",
	"typescript",
	"sql",
	"python",
	"bash",
	"powershell",
	"bat",
	"json",
	"yaml",
	"html",
	"css",
] as const;

const PLAINTEXT = "plaintext" as const;
type LangTag = BundledLanguage | typeof PLAINTEXT;

/** Theme name used for both web and TUI rendering. */
export const SYNTAX_THEME: BundledTheme = "tokyo-night";

let highlighter: Highlighter | null = null;
let initPromise: Promise<Highlighter> | null = null;
const readyListeners = new Set<() => void>();

/**
 * Idempotently load the shiki highlighter. Safe to call multiple
 * times; concurrent calls share a single underlying init.
 *
 * On the web, callers `await getHighlighter()` directly on first
 * render. In the TUI, synchronous callers go through highlightToTokens(),
 * which starts this on demand.
 */
export async function getHighlighter(): Promise<Highlighter> {
	if (highlighter) return highlighter;
	if (!initPromise) {
		initPromise = createHighlighter({
			themes: [SYNTAX_THEME],
			langs: [...SYNTAX_LANGS],
		}).then((h) => {
			highlighter = h;
			const listeners = [...readyListeners];
			readyListeners.clear();
			for (const listener of listeners) listener();
			return h;
		});
	}
	return initPromise;
}

/**
 * Subscribe to the one-shot "highlighter became ready" transition. Listeners
 * registered after the highlighter is already warm are never called (check
 * getHighlighterSync() first). Returns an unsubscribe function.
 */
export function onHighlighterReady(listener: () => void): () => void {
	if (highlighter) return () => {};
	readyListeners.add(listener);
	return () => {
		readyListeners.delete(listener);
	};
}

/** Start init in the background without awaiting it (errors degrade to plain text). */
function startHighlighter(): void {
	if (highlighter || initPromise) return;
	getHighlighter().catch(() => {
		// Leave initPromise set: a failed WASM/grammar load is not retried per
		// render, and every caller keeps the uncolored fallback.
	});
}

/**
 * Block until the highlighter is ready. Callers that must paint highlighted
 * output on their first frame (the TUI attaching to an existing transcript)
 * await this; after it resolves, getHighlighterSync() is safe.
 */
export async function prewarmHighlighter(): Promise<void> {
	await getHighlighter();
}

/**
 * Return the highlighter synchronously, or null if it hasn't been
 * warmed yet. The null return lets render paths degrade to plain text
 * while a lazy init is in flight.
 */
export function getHighlighterSync(): Highlighter | null {
	return highlighter;
}

/**
 * Normalize a fence/extension lang tag to one of SYNTAX_LANGS.
 * Returns "plaintext" for unknown tags. Keeps both consumers
 * consistent on aliasing (e.g. `js` → `javascript`, `ts` →
 * `typescript`, `sh`/`shell` → `bash`).
 */
export function normalizeLang(lang: string | null | undefined): LangTag {
	if (!lang) return PLAINTEXT;
	const lower = lang.toLowerCase();
	const aliased = LANG_ALIASES[lower] ?? lower;
	return (SYNTAX_LANGS as readonly string[]).includes(aliased)
		? (aliased as BundledLanguage)
		: PLAINTEXT;
}

const LANG_ALIASES: Record<string, string> = {
	js: "javascript",
	ts: "typescript",
	tsx: "typescript",
	jsx: "javascript",
	sh: "bash",
	shell: "bash",
	zsh: "bash",
	pwsh: "powershell",
	ps1: "powershell",
	cmd: "bat",
	batch: "bat",
	yml: "yaml",
	htm: "html",
	py: "python",
};

/**
 * Async because callers may invoke before the highlighter has finished
 * loading; subsequent calls hit the cached singleton.
 */
export async function highlightToHtml(
	code: string,
	lang: string | null | undefined,
): Promise<string> {
	const h = await getHighlighter();
	return h.codeToHtml(code, {
		lang: normalizeLang(lang),
		theme: SYNTAX_THEME,
		transformers: [heredocTransformer(), truncationMarkerTransformer()],
	});
}

/**
 * Tokenize code into a 2D array of themed tokens (lines × tokens).
 * Used by the TUI to render <Text color={token.color}> per token.
 *
 * Tokenize a whole block in one call, never line by line: multi-line
 * constructs (heredocs, here-strings, block comments) only highlight
 * correctly when the grammar carries state across lines.
 *
 * Synchronous. Before the highlighter is warm this returns one plain
 * token per line (uncolored) and, for any language other than plaintext,
 * starts the lazy init so onHighlighterReady() listeners can repaint.
 */
export function highlightToTokens(code: string, lang: string | null | undefined): ThemedToken[][] {
	const h = highlighter;
	if (!h) {
		if (normalizeLang(lang) !== PLAINTEXT) startHighlighter();
		// Fallback: one token per line, no color. Preserves layout so
		// callers don't need to special-case the unwarmed path.
		return code.split("\n").map((line) => [{ content: line, offset: 0 } as ThemedToken]);
	}
	const normalized = normalizeLang(lang);
	if (normalized === "bash") {
		return highlightBashTokens(
			code,
			(source) => h.codeToTokens(source, { lang: "bash", theme: SYNTAX_THEME }).tokens,
			SYNTAX_THEME,
		);
	}
	if (normalized !== PLAINTEXT) {
		const cut = highlightAcrossCuts(
			code,
			(source, grammarState) =>
				h.codeToTokens(source, {
					lang: normalized,
					theme: SYNTAX_THEME,
					...(grammarState ? { grammarState } : {}),
				}),
			() =>
				truncationMarkerStyle(
					(c) => h.codeToTokens(c, { lang: "javascript", theme: SYNTAX_THEME }).tokens,
					SYNTAX_THEME,
				),
		);
		if (cut) return cut;
	}
	const result = h.codeToTokens(code, {
		lang: normalized,
		theme: SYNTAX_THEME,
	});
	return result.tokens;
}

/**
 * Shiki transformer applying the heredoc correction to HTML output
 * (`codeToHtml` runs `tokens` hooks; `codeToTokens` does not, so
 * highlightToTokens calls highlightBashTokens directly).
 */
export function heredocTransformer(): ShikiTransformer {
	return {
		name: "bound:heredoc",
		tokens() {
			// `theme` exists only on the single-theme arm of the options union.
			const { lang, theme } = this.options as { lang?: unknown; theme?: unknown };
			if (lang !== "bash" || typeof theme !== "string") return;
			return highlightBashTokens(
				this.source,
				(source) => this.codeToTokens(source, { lang: "bash", theme }).tokens,
				theme,
			);
		},
	};
}

// ---------------------------------------------------------------------------
// Middle-cut previews (#716)
//
// Two producers cut the middle out of a long value and leave a marker line
// between head and tail: Yard previews (`… truncated N chars …`) and the
// universal tool-result cap (`... [truncated N bytes from middle; …] ...`,
// `capToolResultContent` in strings.ts). Tokenizing the cut text as one block
// colors the marker as whatever construct the head was inside (a JSON string,
// usually) and leaves the tail in that wrong state. Instead the head is
// tokenized, the marker gets the theme's comment style, and the tail resumes
// from the head's grammar state, so it carries the color the cut interrupted.
// ---------------------------------------------------------------------------

/** A whole line that marks a middle cut (Yard preview or tool-result cap). */
export const TRUNCATION_MARKER_LINE =
	/^(?:… truncated \d+ chars …|\.\.\. \[truncated \d+ bytes from middle; [^\n]*\] \.\.\.)$/;

type SegmentTokenizer = (
	source: string,
	grammarState: GrammarState | undefined,
) => { tokens: ThemedToken[][]; grammarState?: GrammarState };

const truncationMarkerStyleCache = new Map<string, TokenStyle>();

/** The theme's comment style, read off a JavaScript block comment. */
function truncationMarkerStyle(
	tokenizeJs: (code: string) => ThemedToken[][],
	themeKey: string,
): TokenStyle {
	const cached = truncationMarkerStyleCache.get(themeKey);
	if (cached) return cached;
	const style = styleOf(tokenizeJs("/* x */")[0]?.[0]);
	truncationMarkerStyleCache.set(themeKey, style);
	return style;
}

/** Tokenize around truncation marker lines; null when the code has none. */
function highlightAcrossCuts(
	code: string,
	tokenize: SegmentTokenizer,
	markerStyle: () => TokenStyle,
): ThemedToken[][] | null {
	const lines = code.split("\n");
	if (!lines.some((line) => TRUNCATION_MARKER_LINE.test(line))) return null;
	const style = markerStyle();
	const result: ThemedToken[][] = [];
	let state: GrammarState | undefined;
	let segment: string[] = [];
	let offset = 0;
	const push = (row: readonly ThemedToken[], text: string) => {
		let col = 0;
		result.push(
			row.map((token) => {
				const out = { ...token, offset: offset + col };
				col += token.content.length;
				return out;
			}),
		);
		offset += text.length + 1;
	};
	const flush = () => {
		if (segment.length === 0) return;
		const { tokens, grammarState } = tokenize(segment.join("\n"), state);
		state = grammarState ?? state;
		segment.forEach((text, k) => {
			push(tokens[k] ?? [], text);
		});
		segment = [];
	};
	for (const line of lines) {
		if (TRUNCATION_MARKER_LINE.test(line)) {
			flush();
			push([{ ...style, content: line, offset: 0 }], line);
		} else segment.push(line);
	}
	flush();
	return result;
}

/** Shiki transformer applying the middle-cut handling to HTML output. */
export function truncationMarkerTransformer(): ShikiTransformer {
	return {
		name: "bound:truncation-marker",
		tokens() {
			const { lang, theme } = this.options as { lang?: unknown; theme?: unknown };
			if (typeof lang !== "string" || lang === PLAINTEXT || typeof theme !== "string") return;
			const language = lang as BundledLanguage;
			return (
				highlightAcrossCuts(
					this.source,
					(source, grammarState) =>
						this.codeToTokens(source, {
							lang: language,
							theme,
							...(grammarState ? { grammarState } : {}),
						}),
					() =>
						truncationMarkerStyle(
							(c) => this.codeToTokens(c, { lang: "javascript", theme }).tokens,
							theme,
						),
				) ?? undefined
			);
		},
	};
}

// ---------------------------------------------------------------------------
// Heredocs
//
// The TextMate bash grammar tracks only ONE open heredoc at a time: a second
// `<<` on the same line (`cat <<A; cat <<B`, `cmd 3<<A <<B`) leaves the second
// body tokenized as code, and a delimiter glued to `;` (`<<A;`) never closes so
// the rest of the command turns into heredoc body. It also opens a heredoc on
// the left shift in `$((1<<2))`. We find the heredocs and shifts ourselves,
// tokenize a copy with every opener, shift and body blanked (so the grammar
// only sees ordinary code), then style operators, delimiters and bodies from
// the theme's own heredoc and operator styles. Bodies are literal strings;
// unquoted bodies keep `$var` / `${…}` / `$(…)` expansions highlighted.
// ---------------------------------------------------------------------------

interface HeredocSpan {
	openerLine: number;
	/** Column of `<<`; operator is [openerStart, operatorEnd), delimiter word up to openerEnd. */
	openerStart: number;
	operatorEnd: number;
	openerEnd: number;
	delimiter: string;
	/** `<<-`: leading tabs are stripped before matching the delimiter. */
	stripTabs: boolean;
	/** Any quoting in the delimiter word makes the body fully literal. */
	quoted: boolean;
	/** Body lines are [bodyStart, bodyEnd); bodyEnd is the delimiter line, or lines.length. */
	bodyStart: number;
	bodyEnd: number;
}

type HeredocOpener = Omit<HeredocSpan, "openerLine" | "bodyStart" | "bodyEnd">;

interface ScannedLine {
	openers: HeredocOpener[];
	/** Columns of `<<` that are arithmetic left shifts, not heredoc operators. */
	shifts: number[];
}

const SHELL_WORD_BREAK = /[\s;&|<>()]/;
const COMMENT_START_PREV = /[\s;&|()]/;

/**
 * Heredoc operators and arithmetic shifts on one line, skipping quoted text,
 * comments and `<<<`. `<<` inside `((…))` / `$((…))` is always a shift.
 */
function scanHeredocOpeners(line: string): ScannedLine {
	const found: HeredocOpener[] = [];
	const shifts: number[] = [];
	/** Open parens: `arith` for `((`, `paren` for a lone `(`. */
	const parens: ("arith" | "paren")[] = [];
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (ch === "\\") {
			i++;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "#" && (i === 0 || COMMENT_START_PREV.test(line[i - 1]))) break;
		if (ch === "(") {
			if (line[i + 1] === "(") {
				parens.push("arith");
				i++;
			} else parens.push("paren");
			continue;
		}
		if (ch === ")") {
			const top = parens.at(-1);
			if (top === "paren") parens.pop();
			else if (top === "arith" && line[i + 1] === ")") {
				parens.pop();
				i++;
			}
			continue;
		}
		if (ch !== "<" || line[i + 1] !== "<") continue;
		if (parens.includes("arith")) {
			shifts.push(i);
			i++;
			continue;
		}
		if (line[i + 2] === "<") {
			// `<<<` here-string: a single word, not a heredoc.
			i += 2;
			continue;
		}
		let j = i + 2;
		const stripTabs = line[j] === "-";
		if (stripTabs) j++;
		const operatorEnd = j;
		while (line[j] === " " || line[j] === "\t") j++;
		let delimiter = "";
		let quoted = false;
		let unterminated = false;
		while (j < line.length && !SHELL_WORD_BREAK.test(line[j])) {
			const c = line[j];
			if (c === "'" || c === '"') {
				const close = line.indexOf(c, j + 1);
				if (close < 0) {
					unterminated = true;
					j = line.length;
					break;
				}
				quoted = true;
				delimiter += line.slice(j + 1, close);
				j = close + 1;
				continue;
			}
			if (c === "\\") {
				quoted = true;
				delimiter += line[j + 1] ?? "";
				j += 2;
				continue;
			}
			delimiter += c;
			j++;
		}
		// Pure-digit words are almost always arithmetic shifts (`let x=1<<2`).
		const isShift = !quoted && /^\d+$/.test(delimiter);
		if (isShift) {
			shifts.push(i);
			i++;
			continue;
		}
		if (!unterminated && delimiter !== "") {
			found.push({ openerStart: i, operatorEnd, openerEnd: j, delimiter, stripTabs, quoted });
		}
		i = Math.max(i + 1, j - 1);
	}
	return { openers: found, shifts };
}

interface ShiftOperator {
	line: number;
	col: number;
}

/** Every heredoc in a command; bodies are consumed in opener order, like bash. */
function findHeredocs(lines: readonly string[]): {
	spans: HeredocSpan[];
	shifts: ShiftOperator[];
} {
	const spans: HeredocSpan[] = [];
	const shifts: ShiftOperator[] = [];
	let i = 0;
	while (i < lines.length) {
		const openerLine = i;
		const scanned = scanHeredocOpeners(lines[i]);
		for (const col of scanned.shifts) shifts.push({ line: openerLine, col });
		i++;
		for (const opener of scanned.openers) {
			const bodyStart = i;
			while (i < lines.length) {
				const candidate = opener.stripTabs ? lines[i].replace(/^\t+/, "") : lines[i];
				if (candidate === opener.delimiter) break;
				i++;
			}
			spans.push({ ...opener, openerLine, bodyStart, bodyEnd: i });
			if (i < lines.length) i++;
		}
	}
	return { spans, shifts };
}

type TokenStyle = Pick<ThemedToken, "color" | "bgColor" | "fontStyle" | "htmlStyle">;

function styleOf(token: ThemedToken | undefined): TokenStyle {
	if (!token) return {};
	const { color, bgColor, fontStyle, htmlStyle } = token;
	return { color, bgColor, fontStyle, htmlStyle };
}

interface HeredocStyles {
	operator: TokenStyle;
	delimiter: TokenStyle;
	body: TokenStyle;
	variable: TokenStyle;
	/** Arithmetic operator inside `((…))`, used for `<<` shifts. */
	arithmetic: TokenStyle;
}

/** Read the theme's heredoc styles off a reference snippet the grammar handles. */
const HEREDOC_STYLE_REFERENCE = `cat <<'X'\nb\nX\necho "$v"\n(( a + 1 ))`;
const heredocStyleCache = new Map<string, HeredocStyles>();

function heredocStyles(tokenize: (code: string) => ThemedToken[][], themeKey: string) {
	const cached = heredocStyleCache.get(themeKey);
	if (cached) return cached;
	const ref = tokenize(HEREDOC_STYLE_REFERENCE);
	const styles: HeredocStyles = {
		operator: styleOf(ref[0]?.find((t) => t.content.trim() === "<<")),
		delimiter: styleOf(ref[0]?.find((t) => t.content.includes("X"))),
		body: styleOf(ref[1]?.[0]),
		variable: styleOf(ref[3]?.find((t) => t.content === "$v")),
		arithmetic: styleOf(ref[4]?.find((t) => t.content.trim() === "+")),
	};
	heredocStyleCache.set(themeKey, styles);
	return styles;
}

interface StyledRange {
	start: number;
	end: number;
	style: TokenStyle;
}

/** Re-cut a line's tokens at range boundaries, taking text from `text`. */
function restyleRanges(
	tokens: readonly ThemedToken[],
	text: string,
	ranges: readonly StyledRange[],
): ThemedToken[] {
	const out: ThemedToken[] = [];
	let col = 0;
	for (const token of tokens) {
		const end = col + token.content.length;
		let at = col;
		while (at < end) {
			const range = ranges.find((r) => at >= r.start && at < r.end);
			const nextStarts = ranges.filter((r) => r.start > at).map((r) => r.start);
			const next = range ? Math.min(end, range.end) : Math.min(end, ...nextStarts);
			out.push({
				...(range ? range.style : styleOf(token)),
				content: text.slice(at, next),
				offset: 0,
			});
			at = next;
		}
		col = end;
	}
	return out;
}

function stopFinder(line: string, close: string) {
	let from = -1;
	let found = -1;
	return (s: number): number => {
		if (from !== -1 && s >= from && (found === -1 || found >= s)) return found;
		from = s;
		found = -1;
		for (let k = s; k < line.length; k++) {
			if (line[k] === close || line[k] === "\n") {
				found = k;
				break;
			}
		}
		return found;
	};
}

const isBashIdentStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isBashWordCode = (c: number) => isBashIdentStart(c) || (c >= 48 && c <= 57);
const BASH_SPECIAL_VARS = "0123456789@#?$!*-";

function* bashExpansions(line: string): Generator<{ index: number; text: string }> {
	const brace = stopFinder(line, "}");
	const paren = stopFinder(line, ")");
	let i = line.indexOf("$");
	while (i !== -1) {
		const c = line[i + 1];
		let end = -1;
		if (c === "{") {
			const s = brace(i + 2);
			if (s !== -1 && line[s] === "}") end = s + 1;
		} else if (c === "(") {
			const s = paren(i + 2);
			if (s !== -1 && line[s] === ")") end = s + 1;
		} else if (c !== undefined && isBashIdentStart(c.charCodeAt(0))) {
			end = i + 2;
			while (end < line.length && isBashWordCode(line.charCodeAt(end))) end++;
		} else if (c !== undefined && BASH_SPECIAL_VARS.includes(c)) {
			end = i + 2;
		}
		if (end === -1) {
			i = line.indexOf("$", i + 1);
			continue;
		}
		yield { index: i, text: line.slice(i, end) };
		i = line.indexOf("$", end);
	}
}

function bodyLineTokens(line: string, span: HeredocSpan, styles: HeredocStyles): ThemedToken[] {
	if (line === "") return [];
	if (span.quoted) return [{ ...styles.body, content: line, offset: 0 }];
	const out: ThemedToken[] = [];
	let last = 0;
	for (const { index: at, text } of bashExpansions(line)) {
		if (at > last) out.push({ ...styles.body, content: line.slice(last, at), offset: 0 });
		out.push({ ...styles.variable, content: text, offset: 0 });
		last = at + text.length;
	}
	if (last < line.length) out.push({ ...styles.body, content: line.slice(last), offset: 0 });
	return out;
}

/**
 * Tokenize a bash block with heredoc bodies as strings (see the section
 * comment above). `tokenize` must run the plain bash grammar over its input.
 */
function highlightBashTokens(
	code: string,
	tokenize: (code: string) => ThemedToken[][],
	themeKey: string,
): ThemedToken[][] {
	const lines = code.split(/\r?\n/);
	const { spans, shifts } = findHeredocs(lines);
	if (spans.length === 0 && shifts.length === 0) return tokenize(code);

	const masked = [...lines];
	const openerRanges = new Map<number, StyledRange[]>();
	const bodyOf = new Map<number, HeredocSpan>();
	const delimiterLines = new Set<number>();
	const styles = heredocStyles(tokenize, themeKey);
	for (const shift of shifts) {
		const line = masked[shift.line];
		masked[shift.line] = `${line.slice(0, shift.col)}  ${line.slice(shift.col + 2)}`;
		const ranges = openerRanges.get(shift.line) ?? [];
		ranges.push({ start: shift.col, end: shift.col + 2, style: styles.arithmetic });
		openerRanges.set(shift.line, ranges);
	}
	for (const span of spans) {
		const line = masked[span.openerLine];
		masked[span.openerLine] =
			line.slice(0, span.openerStart) +
			" ".repeat(span.openerEnd - span.openerStart) +
			line.slice(span.openerEnd);
		const ranges = openerRanges.get(span.openerLine) ?? [];
		ranges.push(
			{ start: span.openerStart, end: span.operatorEnd, style: styles.operator },
			{ start: span.operatorEnd, end: span.openerEnd, style: styles.delimiter },
		);
		openerRanges.set(span.openerLine, ranges);
		for (let k = span.bodyStart; k < span.bodyEnd; k++) {
			masked[k] = "";
			bodyOf.set(k, span);
		}
		if (span.bodyEnd < lines.length) {
			masked[span.bodyEnd] = "";
			delimiterLines.add(span.bodyEnd);
		}
	}

	const base = tokenize(masked.join("\n"));
	const result: ThemedToken[][] = [];
	let lineOffset = 0;
	const newlines = code.match(/\r?\n/g) ?? [];
	for (let k = 0; k < lines.length; k++) {
		const text = lines[k];
		const span = bodyOf.get(k);
		const ranges = openerRanges.get(k);
		let row: ThemedToken[];
		if (span) row = bodyLineTokens(text, span, styles);
		else if (delimiterLines.has(k)) row = [{ ...styles.delimiter, content: text, offset: 0 }];
		else if (ranges) row = restyleRanges(base[k] ?? [], text, ranges);
		else row = (base[k] ?? []).map((token) => ({ ...token }));
		let col = 0;
		for (const token of row) {
			token.offset = lineOffset + col;
			col += token.content.length;
		}
		result.push(row);
		lineOffset += text.length + (newlines[k]?.length ?? 0);
	}
	return result;
}

export type { ThemedToken } from "shiki";
