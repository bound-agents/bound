/**
 * Tool-cycle folding compressor for the progressive fidelity middle tier.
 *
 * Mechanically compresses a range of LLMMessages into compact one-liner
 * summaries. No LLM calls — pure deterministic projection over message
 * content. The folded output preserves chronological order and enough
 * semantic signal for the agent to recall what happened without needing
 * full-resolution tool_result blobs.
 *
 * Property contracts (tested in __tests__/tool-cycle-fold.test.ts and
 * __tests__/tier-allocation.property.test.ts):
 *   F1: Source accounting — every message in range is either covered by
 *       exactly one visible line group's `[sourceStart, sourceEnd)` or is a
 *       skipped role (developer/system/cache) reported by `listSkippedIndices`.
 *       Visible ranges never overlap and advance monotonically.
 *   F2: Tool-pair grouping — adjacent tool_call + tool_results fold together
 *   F3: User message preservation — user message text appears verbatim
 *   F4: Line length bound — no FoldedLine.text exceeds MAX_FOLDED_LINE_CHARS
 *   F5: Determinism — same input → same output
 *   F6: Graceful empty — empty input range → empty output array
 */

import type { LLMMessage } from "@bound/llm";

export const MAX_FOLDED_LINE_CHARS = 300;
const ASSISTANT_PREVIEW_CHARS = 200;

export interface FoldedLine {
	/** The one-liner representation of this message or group. */
	text: string;
	/** Approximate token count (chars / 4 heuristic for short strings). */
	tokens: number;
	/**
	 * Number of source messages attributed to this line. The first line of a
	 * tool-cycle group carries the whole group's count; continuation lines carry
	 * 0. Equals `sourceEnd - sourceStart` on group-start lines.
	 */
	sourceCount: number;
	/** Inclusive index (into the folded input array) of the first source message of this line's group. */
	sourceStart: number;
	/** Exclusive index of the end of this line's source group. */
	sourceEnd: number;
	/**
	 * True on the first line of a source group. Budget trimming may only cut at
	 * a group start, otherwise the kept suffix would claim a group whose earlier
	 * lines were rejected.
	 */
	groupStart: boolean;
}

/** Roles folding omits from the visible digest (internal plumbing / synthetic context). */
function isSkippedFoldRole(role: string): boolean {
	return role !== "tool_call" && role !== "user" && role !== "assistant" && role !== "tool_result";
}

/**
 * Fold a range of messages into compact one-liners.
 *
 * @param messages Full history message array
 * @param startIndex Inclusive start of the range to fold
 * @param endIndex Exclusive end of the range to fold
 * @returns Folded lines in chronological order
 */
export function foldMessages(
	messages: ReadonlyArray<LLMMessage>,
	startIndex: number,
	endIndex: number,
): FoldedLine[] {
	if (startIndex >= endIndex || startIndex >= messages.length) return [];

	const effectiveEnd = Math.min(endIndex, messages.length);
	const results: FoldedLine[] = [];
	let i = startIndex;

	// Push the lines of one source group [groupStart, groupEnd). The first line
	// carries the group's source count and range; later lines are continuations.
	const pushGroup = (texts: string[], groupStart: number, groupEnd: number) => {
		texts.forEach((text, idx) => {
			results.push({
				text,
				tokens: estimateTokens(text),
				sourceCount: idx === 0 ? groupEnd - groupStart : 0,
				sourceStart: groupStart,
				sourceEnd: groupEnd,
				groupStart: idx === 0,
			});
		});
	};

	while (i < effectiveEnd) {
		const msg = messages[i];

		if (msg.role === "tool_call") {
			// Identify the tool_call + subsequent tool_result(s) group.
			const toolUses = extractToolUses(msg.content);
			const resultStartIdx = i + 1;
			let resultCount = 0;
			while (
				resultStartIdx + resultCount < effectiveEnd &&
				messages[resultStartIdx + resultCount].role === "tool_result"
			) {
				resultCount++;
			}
			const groupEnd = resultStartIdx + resultCount;
			const texts: string[] = [];

			if (toolUses.length === 0) {
				// Malformed tool_call with no parseable tool_use blocks.
				texts.push(clamp("[tool] (unparseable tool call)"));
			} else if (resultCount === 0) {
				// Orphan tool_call — no result followed.
				for (const tu of toolUses) {
					texts.push(
						isReadClassTool(tu.name)
							? buildReadActionLine(tu.input, "(no result)")
							: clamp(`[tool] ${tu.name}(${tu.hint}) → (no result)`),
					);
				}
			} else {
				// Parallel results can finish in a different order than the requests.
				// Match explicit IDs first. Where either side lacks an ID, legacy
				// positional matching may use an otherwise unclaimed result.
				const pending = messages.slice(resultStartIdx, groupEnd);
				const byId = new Map<string, number>();
				for (const [idx, result] of pending.entries()) {
					const id = result.tool_use_id;
					if (id && !byId.has(id)) byId.set(id, idx);
				}
				const matched = new Set<number>();
				const pairIndices = toolUses.map(({ id }) => {
					const idx = id ? byId.get(id) : undefined;
					if (idx === undefined || matched.has(idx)) return undefined;
					matched.add(idx);
					return idx;
				});
				const unclaimed = [...pending.keys()].filter((idx) => !matched.has(idx));
				const anonymous = unclaimed.filter((idx) => !pending[idx].tool_use_id);
				let nextUnclaimed = 0;
				let nextAnonymous = 0;
				for (const [useIdx, tu] of toolUses.entries()) {
					let idx = pairIndices[useIdx];
					if (idx === undefined) {
						if (tu.id) {
							while (matched.has(anonymous[nextAnonymous])) nextAnonymous++;
							idx = anonymous[nextAnonymous++];
						} else {
							while (matched.has(unclaimed[nextUnclaimed])) nextUnclaimed++;
							idx = unclaimed[nextUnclaimed++];
						}
					}
					const result = idx === undefined ? undefined : pending[idx];
					if (idx !== undefined) matched.add(idx);
					texts.push(
						isReadClassTool(tu.name)
							? buildReadActionLine(
									tu.input,
									result ? detectResultError(result.content) : "(no result)",
								)
							: clamp(
									`[tool] ${tu.name}(${tu.hint}) → ${result ? extractResultSummary(result.content) : "(no result)"}`,
								),
					);
				}
				for (const [idx, result] of pending.entries()) {
					if (!matched.has(idx))
						texts.push(clamp(`[tool] ?(…) → ${extractResultSummary(result.content)}`));
				}
			}

			pushGroup(texts, i, groupEnd);
			i = groupEnd;
		} else if (msg.role === "user") {
			const text = extractTextContent(msg.content);
			pushGroup([clamp(`[user] ${text}`)], i, i + 1);
			i++;
		} else if (msg.role === "assistant") {
			const text = extractTextContent(msg.content);
			const preview =
				text.length > ASSISTANT_PREVIEW_CHARS
					? `${text.slice(0, ASSISTANT_PREVIEW_CHARS)}...`
					: text;
			pushGroup([clamp(`[assistant] ${preview}`)], i, i + 1);
			i++;
		} else if (msg.role === "tool_result") {
			// Orphan tool_result (no preceding tool_call in this range).
			const summary = extractResultSummary(msg.content);
			pushGroup([clamp(`[tool result] ${summary}`)], i, i + 1);
			i++;
		} else {
			// developer, system, cache — skipped from the visible digest. They
			// produce no line; `listSkippedIndices` reports them explicitly so
			// callers can account for them instead of inferring positions from
			// summed counts (#481).
			i++;
		}
	}

	return results;
}

/**
 * Indices in `[startIndex, endIndex)` whose roles folding omits from the
 * visible digest. Together with the visible lines' source ranges this
 * partitions the folded input exactly.
 */
export function listSkippedIndices(
	messages: ReadonlyArray<LLMMessage>,
	startIndex: number,
	endIndex: number,
): number[] {
	const out: number[] = [];
	const end = Math.min(endIndex, messages.length);
	for (let i = Math.max(0, startIndex); i < end; i++) {
		if (isSkippedFoldRole(messages[i].role)) out.push(i);
	}
	return out;
}

// ---------------------------------------------------------------------------
// Extraction helpers
// ---------------------------------------------------------------------------

interface ToolUseInfo {
	id?: string;
	name: string;
	hint: string;
	/** Raw tool input, when structurally available (JSON ContentBlock[] form). */
	input?: Record<string, unknown>;
}

/**
 * Read-class tools return a file BODY as their result. Folding that body is
 * both lossy (a near-random fragment, not the lines the agent needs) and
 * stale-prone (the file is usually being edited concurrently). Instead we fold
 * read-class calls to an accurate ACTION line derived from the call args
 * (path + line range), never the body — see `buildReadActionLine`.
 *
 * Matched by exact name `read` or any `*_read` suffix (e.g. `boundless_read`),
 * so platform-prefixed variants are covered without an enumerated list. Other
 * file-inspecting tools (grep/glob/list) are intentionally NOT read-class:
 * their results are already compact match/path lists that `extractResultSummary`
 * folds usefully, and they are the agent's actual findings, not a file body.
 */
function isReadClassTool(name: string): boolean {
	return name === "read" || name.endsWith("_read");
}

/**
 * Render a read-class call as an action line from its ARGS. Drops the file body
 * (the lost-then-re-read content) but keeps a precise re-read target: the full
 * path and, when present, the exact line range. On a failed read the error
 * signal is preserved instead of silently implying success.
 */
function buildReadActionLine(
	input: Record<string, unknown> | undefined,
	errorDetail: string | null,
): string {
	const path =
		typeof input?.file_path === "string"
			? input.file_path
			: typeof input?.path === "string"
				? input.path
				: "(unknown path)";
	const offset = typeof input?.offset === "number" ? input.offset : undefined;
	const limit = typeof input?.limit === "number" ? input.limit : undefined;

	let range = "";
	if (offset !== undefined && limit !== undefined) {
		range = ` lines ${offset}-${offset + limit - 1} (${limit} lines)`;
	} else if (limit !== undefined) {
		range = ` (${limit} lines)`;
	} else if (offset !== undefined) {
		range = ` from line ${offset}`;
	}

	const errSuffix = errorDetail ? ` -> ${errorDetail}` : "";
	return clamp(`[read] ${path}${range}${errSuffix}`);
}

/**
 * Detect a read failure from the frozen result content. Returns a short error
 * fragment, or null on success. Pure: same frozen content -> same verdict.
 *
 * CRITICAL: a successful read returns the file BODY, which routinely contains
 * the word "error" mid-line (comments, identifiers, string literals). A naive
 * substring scan both false-flags success AND leaks a body fragment into the
 * error suffix — the exact content-loss-adjacent bug this fold fix exists to
 * prevent. Read output is line-number prefixed (`  95<tab>...`), so a real body
 * line never STARTS with an error token. Anchor detection accordingly:
 *   1. a non-zero `Exit code:` (the unambiguous failure signal), or
 *   2. an error token at the START of a content line (after stripping the
 *      boundless banner / `stdout:` markers / leading whitespace) — i.e. the
 *      result IS an error message, not a body that mentions one.
 */
function detectResultError(content: string | unknown[]): string | null {
	const text = extractTextContent(content);

	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (line.length === 0) continue;
		// Skip structural noise (banner, stream markers).
		if (line.startsWith("[boundless]") || /^(stdout|stderr):?$/i.test(line)) continue;
		// Exit metadata must open the result, not merely appear in the file body.
		const exitMatch = line.match(/^exit[_ ]code:?\s*(\d+)$/i);
		if (exitMatch) return exitMatch[1] === "0" ? null : `exit ${exitMatch[1]}`;
		// First substantive line: error only if it OPENS with an error token.
		if (/^(error\b|enoent\b|eacces\b|eisdir\b|failed\b|no such file|not found)/i.test(line)) {
			return line.length > 60 ? `${line.slice(0, 57)}...` : line;
		}
		// Any other first substantive line means a non-error result; stop scanning
		// so a later body line that happens to start with "error" can't trip us.
		return null;
	}
	return null;
}

function extractToolUses(content: string | unknown[]): ToolUseInfo[] {
	if (typeof content === "string") {
		return extractToolUsesFromString(content);
	}
	if (!Array.isArray(content)) return [];

	const uses: ToolUseInfo[] = [];
	for (const block of content) {
		if (isToolUseBlock(block)) {
			uses.push({
				id: block.id,
				name: block.name ?? "unknown",
				hint: extractInputHint(block.input),
				input:
					block.input && typeof block.input === "object"
						? (block.input as Record<string, unknown>)
						: undefined,
			});
		}
	}
	return uses;
}

function extractToolUsesFromString(content: string): ToolUseInfo[] {
	// Attempt JSON parse for ContentBlock[] serialized as string.
	if (content.startsWith("[")) {
		try {
			const parsed = JSON.parse(content);
			if (Array.isArray(parsed)) {
				return extractToolUses(parsed);
			}
		} catch {
			// Not valid JSON — try heuristic extraction.
		}
	}

	// Heuristic: look for tool name in common formats.
	// Warm-compaction stub format: "[Tool result truncated..." — not a tool_call.
	// Synthetic tool_call content sometimes looks like: "tool_use: name(args)"
	const nameMatch = content.match(/tool_use[^a-z]*([a-z_]+)/i);
	if (nameMatch) {
		return [{ name: nameMatch[1], hint: "…" }];
	}

	return [{ name: "unknown", hint: "…" }];
}

function isToolUseBlock(
	block: unknown,
): block is { type: "tool_use"; id?: string; name: string; input: Record<string, unknown> } {
	return (
		typeof block === "object" &&
		block !== null &&
		(block as Record<string, unknown>).type === "tool_use"
	);
}

function extractInputHint(input: unknown): string {
	if (!input || typeof input !== "object") return "…";
	const entries = Object.entries(input as Record<string, unknown>);
	if (entries.length === 0) return "…";

	// Use the first key's value as the hint.
	const [key, value] = entries[0];
	const valueStr = typeof value === "string" ? value : JSON.stringify(value);
	const hint = valueStr.length > 60 ? `${valueStr.slice(0, 57)}...` : valueStr;
	// For common patterns, use key=value; for single-param tools, just the value.
	if (entries.length === 1) return hint;
	return `${key}=${hint}`;
}

function extractResultSummary(content: string | unknown[]): string {
	const text = extractTextContent(content);

	// Warm-compaction stub format detection.
	if (text.startsWith("[Tool result truncated for inline display")) {
		// Extract the preview portion after the stub header.
		const newlineIdx = text.indexOf("\n");
		if (newlineIdx >= 0 && newlineIdx < text.length - 1) {
			const preview = text.slice(newlineIdx + 1).trim();
			return preview.length > 80 ? `${preview.slice(0, 77)}...` : preview;
		}
		return "truncated";
	}

	// Look for exit code pattern (common in bash tool results, including the
	// boundless `Exit code: N\nstdout:\n<output>` shape).
	const firstLine = text
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line && !line.startsWith("[boundless]"));
	const exitMatch = firstLine?.match(/^exit[_ ]code:?\s*(\d+)$/i);
	if (exitMatch) {
		const exitCode = exitMatch[1];
		// Find the first substantive output line so the digest records WHAT the
		// command found, not just that it ran. Skip structural noise: the
		// exit-code line itself, the boundless `[boundless] host=…` banner,
		// bracketed stubs, and the bare `stdout:` / `stderr:` stream markers.
		const summaryLine = text
			.split("\n")
			.map((l) => l.trim())
			.find(
				(l) =>
					l.length > 0 &&
					!/exit[_ ]code/i.test(l) &&
					!l.startsWith("[") &&
					!/^(stdout|stderr):?$/i.test(l),
			);
		if (summaryLine) {
			return `exit ${exitCode}, ${summaryLine.length > 80 ? `${summaryLine.slice(0, 77)}...` : summaryLine}`;
		}
		return `exit ${exitCode}`;
	}

	// Look for success/failure indicators.
	if (
		text.includes("success") ||
		text.includes("Success") ||
		text.includes("Edited ") ||
		text.includes("Wrote ")
	) {
		return "success";
	}
	if (text.includes("error") || text.includes("Error") || text.includes("FAILED")) {
		const firstError = text.match(/(?:error|Error|FAILED)[^\n]{0,60}/);
		return firstError ? firstError[0].trim() : "error";
	}

	// Default: first 80 chars.
	const trimmed = (text.split("\n").find((line) => line.trim()) ?? text).trim();
	return trimmed.length > 80 ? `${trimmed.slice(0, 77)}...` : trimmed;
}

function extractTextContent(content: string | unknown[]): string {
	if (typeof content === "string") {
		// Tool results are frequently persisted as a JSON-serialized
		// ContentBlock[] STRING (e.g. boundless/MCP results:
		// `[{"type":"text","text":"…"}]`). Unwrap that to the joined text so the
		// fold summarizes the actual output instead of leaking the raw block
		// JSON into the digest. Pure + deterministic: same frozen string → same
		// parse → same text. Mirrors the array branch below.
		if (content.startsWith("[")) {
			try {
				const parsed = JSON.parse(content);
				if (Array.isArray(parsed)) return collectBlockText(parsed);
			} catch {
				// Not valid JSON — fall through and treat as plain text.
			}
		}
		return content;
	}
	if (!Array.isArray(content)) return "";
	return collectBlockText(content);
}

/**
 * Join the `text` of every text block in a ContentBlock array. Returns the
 * `[non-text content]` sentinel when no text block is present.
 */
function collectBlockText(blocks: unknown[]): string {
	const texts: string[] = [];
	for (const block of blocks) {
		if (typeof block === "object" && block !== null) {
			const b = block as Record<string, unknown>;
			if (b.type === "text" && typeof b.text === "string") {
				texts.push(b.text);
			}
		}
	}
	if (texts.length > 0) return texts.join("\n");
	return "[non-text content]";
}

function clamp(text: string): string {
	if (text.length <= MAX_FOLDED_LINE_CHARS) return text;
	return `${text.slice(0, MAX_FOLDED_LINE_CHARS - 3)}...`;
}

function estimateTokens(text: string): number {
	// Short strings: chars/4 is a reasonable heuristic for cl100k_base.
	// Avoids the cost of running tiktoken on every folded line during assembly.
	return Math.ceil(text.length / 4);
}

/**
 * Collapse runs of CONSECUTIVE identical folded lines into a single `… ×N`
 * line. A long autonomous run that re-reads the same region produces many
 * byte-identical `[read] …` action lines; this renders them as one.
 *
 * Applied at digest-render time (after the tier budget-trim in tier-allocation),
 * NEVER inside `foldMessages`: the tier allocator walks folded lines assuming
 * each covers a contiguous, monotonically-advancing source range, and collapsing
 * non-adjacent lines would corrupt that accounting. Restricting dedup to
 * ADJACENT duplicates keeps the chronological story intact (a read, an edit,
 * then the same read again stays three lines) and is what the agent actually
 * needs to see — a tight loop, not scattered coincidences.
 *
 * Accounting: the collapsed line sums `sourceCount` across the run (coverage
 * invariant), spans the run's merged source range, but keeps a single line's
 * `tokens` (the rendered cost). Pure and deterministic: same input ->
 * byte-identical output, so the digest stays cache-stable.
 */
export function dedupeFoldedLines(lines: FoldedLine[]): FoldedLine[] {
	if (lines.length === 0) return [];
	const out: FoldedLine[] = [];
	let i = 0;
	while (i < lines.length) {
		let runEnd = i + 1;
		while (runEnd < lines.length && lines[runEnd].text === lines[i].text) runEnd++;
		const runLength = runEnd - i;
		const run = lines.slice(i, runEnd);
		const summedSource = run.reduce((sum, l) => sum + l.sourceCount, 0);
		const sourceStart = Math.min(...run.map((l) => l.sourceStart));
		const sourceEnd = Math.max(...run.map((l) => l.sourceEnd));
		if (runLength === 1) {
			out.push({ ...lines[i], sourceCount: summedSource });
		} else {
			const text = clamp(`${lines[i].text} ×${runLength}`);
			out.push({
				text,
				tokens: estimateTokens(text),
				sourceCount: summedSource,
				sourceStart,
				sourceEnd,
				groupStart: lines[i].groupStart,
			});
		}
		i = runEnd;
	}
	return out;
}
