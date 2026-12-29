/**
 * Format a file attachment reference for inclusion in a user message.
 * All attachment types (text, binary) get the same compact format
 * that points to where the file is stored in the VFS.
 */
export function formatFileAttachment(name: string, path: string, sizeBytes: number): string {
	return `[Attached file: ${name} — saved to ${path} (${sizeBytes} bytes)]`;
}

/** Source/visual row budget for the terminal tool-result preview and inspector. */
export const TOOL_RESULT_HEAD_ROWS = 16;
export const TOOL_RESULT_TAIL_ROWS = 16;
export const TOOL_RESULT_MAX_LINES = TOOL_RESULT_HEAD_ROWS + TOOL_RESULT_TAIL_ROWS;
export const TOOL_RESULT_INSPECT_HINT = "inspect";

type MarkdownContainer = { kind: "quote" } | { kind: "item"; marker: string; row: number };

interface MarkdownFence {
	prefix: string;
	delimiter: string;
	opener: string;
}

const quotePrefix = /^ {0,3}>[ \t]?/;
const itemPrefix = /^ {0,3}(?:[-+*]|\d{1,9}[.)])( +|$)/;
const fencePrefix = /^( {0,3})(`{3,}|~{3,})/;

/** Find the fences crossing either cut boundary. Only scan block prefixes;
 * a full Markdown parse would also tokenize all of the discarded content. */
function fencesAtCut(lines: readonly string[], tailStart: number) {
	const containers: MarkdownContainer[] = [];
	let open: MarkdownFence | undefined;
	let headFence: MarkdownFence | undefined;
	for (let row = 0; row <= tailStart; row++) {
		const line = lines[row].replace(/\r$/, "");
		let offset = 0;
		let depth = 0;
		let prefix = "";
		let openerPrefix = "";
		for (const container of containers) {
			if (container.kind === "quote") {
				const quote = quotePrefix.exec(line.slice(offset))?.[0];
				if (!quote) break;
				offset += quote.length;
				prefix += quote;
				openerPrefix += quote;
			} else {
				const width = container.marker.length;
				let spaces = 0;
				while (spaces < width && line[offset + spaces] === " ") spaces++;
				// Blank lines can omit list indentation but still need any outer `>`.
				if (spaces < width && offset + spaces < line.length) break;
				offset += spaces;
				const padding = " ".repeat(width);
				prefix += padding;
				// Restart items introduced in the omitted region without copying prose.
				openerPrefix += container.row >= TOOL_RESULT_HEAD_ROWS ? container.marker : padding;
			}
			depth++;
		}
		if (depth < containers.length) {
			containers.length = depth;
			open = undefined;
		}
		if (row === tailStart) break;
		if (!open) {
			while (offset < line.length) {
				const rest = line.slice(offset);
				const quote = quotePrefix.exec(rest)?.[0];
				if (quote) {
					containers.push({ kind: "quote" });
					offset += quote.length;
					prefix += quote;
					openerPrefix += quote;
					continue;
				}
				const item = itemPrefix.exec(rest);
				// A thematic break is not a list item.
				if (!item || /^ {0,3}(?:(?:- *){3,}|(?:\* *){3,})$/.test(rest)) break;
				const marker = item[1].length > 4 ? item[0].slice(0, 1 - item[1].length) : item[0];
				containers.push({ kind: "item", marker: item[1] ? marker : `${marker} `, row });
				offset += marker.length;
				prefix += " ".repeat(marker.length);
				openerPrefix += marker;
			}
		}
		const match = fencePrefix.exec(line.slice(offset));
		if (match) {
			const [, indent, delimiter] = match;
			const info = line.slice(offset + match[0].length);
			if (open) {
				if (delimiter.startsWith(open.delimiter) && /^[ \t]*$/.test(info)) open = undefined;
			} else if (delimiter[0] !== "`" || !info.includes("`")) {
				open = {
					prefix: prefix + indent,
					delimiter,
					opener: openerPrefix + lines[row].slice(offset),
				};
			}
		}
		if (row + 1 === TOOL_RESULT_HEAD_ROWS) headFence = open;
	}
	return { headFence, tailFence: open };
}

/** Clip Markdown source before rendering an aux result's head and tail. */
export function clipToolResultSourceLines(
	lines: readonly string[],
	maxLines: number = TOOL_RESULT_MAX_LINES,
): string {
	if (lines.length <= maxLines) return lines.join("\n");
	const omitted = lines.length - TOOL_RESULT_MAX_LINES;
	const tailStart = lines.length - TOOL_RESULT_TAIL_ROWS;
	const { headFence, tailFence } = fencesAtCut(lines, tailStart);
	const eol = lines[TOOL_RESULT_HEAD_ROWS - 1]?.endsWith("\r") ? "\r" : "";
	const marker = `… ${omitted} more ${omitted === 1 ? "line" : "lines"} · ${TOOL_RESULT_INSPECT_HINT}`;
	const clipped = lines.slice(0, TOOL_RESULT_HEAD_ROWS);
	// Keep the marker in a fence when either side has one so the highlighter
	// can style it without feeding it into the grammar. An unchanged opener
	// means the same block: keep it continuous to carry syntax state across.
	if (!headFence && tailFence) clipped.push(tailFence.opener);
	clipped.push(`${(headFence ?? tailFence)?.prefix ?? ""}${marker}${eol}`);
	if (headFence && headFence !== tailFence) {
		clipped.push(`${headFence.prefix}${headFence.delimiter}${eol}`);
		if (tailFence) clipped.push(tailFence.opener);
	}
	clipped.push(...lines.slice(tailStart));
	return clipped.join("\n");
}

/**
 * Universal cap on tool result content size, in bytes.
 *
 * Applied at two boundaries to prevent any single tool result from blowing up
 * context: (1) the agent-loop dispatch boundary for native/builtin/sandbox/
 * platform tools, and (2) the WebSocket `tool:result` ingestion path for
 * client-deferred tool results.
 *
 * Per-tool caps (read tool's MAX_BYTES, query tool's MAX_OUTPUT_BYTES) still
 * run first inside their respective tools and produce more informative
 * truncation. This cap is a final backstop
 * for tools that don't enforce their own — most notably the native bash
 * tool's stdout/stderr passthrough and any uncapped MCP-bridged tool result.
 */
export const MAX_TOOL_RESULT_BYTES = 256 * 1024;

/**
 * Apply the universal tool-result byte cap to a string. Truncates from the
 * middle, keeping `MAX_TOOL_RESULT_BYTES / 2` bytes of head and tail with a
 * single-line marker between. Middle truncation preserves the tail of the
 * output (errors, exit codes, summaries) which often appears at the end.
 *
 * Returns the input unchanged when within budget. Operates on UTF-8 byte
 * length to match how the result is ultimately serialized over the wire and
 * persisted in the messages table.
 *
 * Idempotent on already-capped input: a string at or below the cap is
 * returned by reference.
 */
export function capToolResultContent(content: string): string {
	const totalBytes = Buffer.byteLength(content, "utf8");
	if (totalBytes <= MAX_TOOL_RESULT_BYTES) return content;

	// Compute the marker first using an upper-bound dropped-byte count so we
	// can subtract its size from the half-budgets. Using `totalBytes` as the
	// upper bound makes the rendered marker the same width or wider than the
	// real one, so the final result always fits within MAX_TOOL_RESULT_BYTES.
	const buildMarker = (droppedBytes: number): string =>
		`\n... [truncated ${droppedBytes} bytes from middle; tool result exceeded ${MAX_TOOL_RESULT_BYTES}-byte cap — re-run with a narrower scope or pipe through head/grep] ...\n`;
	const markerUpperBound = Buffer.byteLength(buildMarker(totalBytes), "utf8");

	const usableBytes = MAX_TOOL_RESULT_BYTES - markerUpperBound;
	if (usableBytes <= 0) {
		// Pathological: cap is smaller than the marker itself. Return just the
		// marker with the actual dropped count (= entire input).
		return buildMarker(totalBytes);
	}
	const halfBytes = Math.floor(usableBytes / 2);

	let headEnd = 0;
	let headBytes = 0;
	for (const point of content) {
		const charBytes = Buffer.byteLength(point, "utf8");
		if (headBytes + charBytes > halfBytes) break;
		headBytes += charBytes;
		headEnd += point.length;
	}

	let tailStart = content.length;
	let tailBytes = 0;
	while (tailStart > headEnd) {
		const pointStart = splitsSurrogatePair(content, tailStart - 1) ? tailStart - 2 : tailStart - 1;
		const charBytes = Buffer.byteLength(content.slice(pointStart, tailStart), "utf8");
		if (tailBytes + charBytes > halfBytes) break;
		tailBytes += charBytes;
		tailStart = pointStart;
	}

	const head = content.slice(0, headEnd);
	const tail = content.slice(tailStart);
	const droppedBytes = totalBytes - headBytes - tailBytes;
	return `${head}${buildMarker(droppedBytes)}${tail}`;
}

/**
 * Append a `[duration: N.NNNs]` suffix to a tool result string. The shape
 * of the returned content matches the input shape:
 *
 * - Plain string content → suffix is appended as `\n\n[duration: N.NNNs]`.
 * - JSON-serialized `ContentBlock[]` content → an additional `text`
 *   ContentBlock is appended to the array.
 *
 * Negative `elapsedMs` returns the input unchanged (defensive against
 * clock skew on the WS-deferred client tool path where elapsed is derived
 * from `now - dispatch created_at` across hosts).
 *
 * Call BEFORE `capToolResultContent` so the universal 256 KiB cap honors
 * the total budget; the middle-cut marker preserves the suffix in the tail.
 *
 * See bound-agents/bound#77.
 */
export function appendToolDuration(content: string, elapsedMs: number): string {
	if (elapsedMs < 0) return content;

	const seconds = (elapsedMs / 1000).toFixed(3);
	const suffix = `[duration: ${seconds}s]`;

	if (content.length > 0 && content[0] === "[") {
		try {
			const parsed = JSON.parse(content);
			if (Array.isArray(parsed)) {
				parsed.push({ type: "text", text: suffix });
				return JSON.stringify(parsed);
			}
		} catch {
			// Fall through — plain string starting with '[' but not valid JSON.
		}
	}

	return `${content}\n\n${suffix}`;
}

/**
 * Inverse of `appendToolDuration`: strip the `[duration: N.NNNs]` marker the
 * dispatch layer appends to every tool result, recovering the original content.
 * Mirrors both shapes the append produces:
 *
 * - Plain string → removes a trailing `\n\n[duration: N.NNNs]`.
 * - JSON-serialized `ContentBlock[]` → pops a trailing `text` block whose text
 *   is exactly the marker, re-serializing the remaining array.
 *
 * Idempotent, and a no-op on content that carries no marker. The web MCP-App
 * reconstruct path uses this so an app that `JSON.parse`s its tool result (e.g.
 * github's get-me, which reads `content[].text`) sees the original payload
 * rather than the payload plus a trailing footer that breaks the parse.
 *
 * See bound-agents/bound#77.
 */
const DURATION_SUFFIX_RE = /\n\n\[duration: \d+\.\d{3}s\]$/;
const DURATION_MARKER_RE = /^\[duration: \d+\.\d{3}s\]$/;

export function stripToolDuration(content: string): string {
	if (content.length > 0 && content[0] === "[") {
		try {
			const parsed = JSON.parse(content);
			if (Array.isArray(parsed) && parsed.length > 0) {
				const last = parsed[parsed.length - 1] as { type?: unknown; text?: unknown };
				if (
					last &&
					typeof last === "object" &&
					last.type === "text" &&
					typeof last.text === "string" &&
					DURATION_MARKER_RE.test(last.text)
				) {
					return JSON.stringify(parsed.slice(0, -1));
				}
			}
			return content;
		} catch {
			// Fall through — plain string starting with '[' but not valid JSON.
		}
	}
	return content.replace(DURATION_SUFFIX_RE, "");
}

/** The longest start of `content` that fits in `maxBytes` of UTF-8, never splitting a character. */
export function headWithinBytes(content: string, maxBytes: number): string {
	if (Buffer.byteLength(content, "utf8") <= maxBytes) return content;
	let end = 0;
	let bytes = 0;
	for (const point of content) {
		const charBytes = Buffer.byteLength(point, "utf8");
		if (bytes + charBytes > maxBytes) break;
		bytes += charBytes;
		end += point.length;
	}
	return content.slice(0, end);
}

function splitsSurrogatePair(str: string, index: number): boolean {
	const before = str.charCodeAt(index - 1);
	const after = str.charCodeAt(index);
	return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/** Like String.slice, but excludes any surrogate pair that crosses either boundary. */
export function safeSlice(str: string, start: number, end: number): string {
	const normalize = (index: number) => {
		const integer = Math.trunc(index) || 0;
		return integer < 0 ? Math.max(0, str.length + integer) : Math.min(str.length, integer);
	};
	const from = normalize(start);
	const to = normalize(end);
	return str.slice(
		splitsSurrogatePair(str, from) ? from + 1 : from,
		splitsSurrogatePair(str, to) ? to - 1 : to,
	);
}

/**
 * Locale-independent string comparator (UTF-16 code-unit order).
 *
 * `localeCompare` consults the host ICU locale — an environmental input.
 * Anywhere sort order influences cached or fingerprinted bytes (the R-VC25
 * stable prefix, input fingerprints, tool fingerprints), two hosts with
 * different locales could produce different output for identical data,
 * breaking cross-host cache reuse and misclassifying drift. Use this for
 * any sort feeding deterministic output; reserve `localeCompare` for
 * human-facing display ordering.
 */
export function compareBytewise(a: string, b: string): number {
	if (a < b) return -1;
	if (a > b) return 1;
	return 0;
}

/**
 * Escape a string for safe inclusion inside a double-quoted XML attribute
 * value. Escapes the five XML predefined entities (`& < > " '`).
 *
 * The volatile-context XML renderers (Live State `<thread>/<file>/<task>/…`,
 * the `<stable-context>` model topology) carry thread titles, file paths,
 * memory keys, and advisory titles as attribute values — content that
 * routinely contains backticks, `&`, `<`, and quotes (e.g. a thread titled
 * ``Can you fix the `mxc` policy…``). A stray `&` or `<` would make the
 * fragment ill-formed, so every attribute value MUST route through this.
 *
 * Deterministic and locale-independent: the replacement order is fixed and
 * `&` is escaped first so already-escaped entities are not double-escaped on
 * a single pass. Safe to feed the R-VC25 stable-prefix bytes.
 */
export function escapeXmlAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

/**
 * Strip leading and trailing `-` characters in one linear pass from each end.
 * Replaces `/^-+|-+$/g`, whose trailing alternative backtracks polynomially on
 * long dash runs.
 */
export function trimHyphens(s: string): string {
	let start = 0;
	let end = s.length;
	while (start < end && s.charCodeAt(start) === 45) start++;
	while (end > start && s.charCodeAt(end - 1) === 45) end--;
	return s.slice(start, end);
}
