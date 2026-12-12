/**
 * Live tool-call input streaming for chat surfaces (web UI, boundless TUI).
 *
 * The agent loop forwards every `tool_use_start` / `tool_use_args` /
 * `tool_use_end` stream chunk over `stream:chunk`, the same channel that
 * carries `text` and `thinking` deltas. Surfaces accumulate those chunks into
 * one in-flight entry per tool-call id and render a live preview until the
 * persisted `tool_call` row (or the client-side `tool:call` dispatch) takes
 * over. This module holds the pure accumulator and a tolerant parser that turns
 * a partial JSON argument prefix into readable `key: value` fields.
 */

import { safeSlice } from "./strings.js";

/** One tool call whose input is still streaming (or just finished streaming). */
export interface StreamingToolInput {
	/** Provider tool-call id; matches the persisted `tool_use.id` and `tool:call` `call_id`. */
	id: string;
	name: string;
	/** Concatenated `partial_json` deltas received so far. */
	partialArgs: string;
	/** True once `tool_use_end` arrived; the call is waiting to persist / dispatch. */
	done: boolean;
	/**
	 * Set when a precommitted call already finished (`tool_use_complete`) while
	 * sibling calls may still be streaming; `isError` mirrors its exit status.
	 */
	completed?: { isError: boolean };
}

/** The subset of a stream chunk the accumulator reads. Non-tool chunks pass through untouched. */
export interface StreamingToolChunk {
	type?: string;
	id?: string;
	name?: string;
	partial_json?: string;
	is_error?: boolean;
}

/**
 * Fold one stream chunk into the in-flight list. Returns the same array when
 * the chunk changes nothing, so callers can skip a re-render by identity.
 *
 * - `tool_use_start` appends a fresh entry (a repeated id restarts that entry).
 * - `tool_use_args` appends its delta to the matching entry; an id with no
 *   start is dropped rather than shown under an unknown name.
 * - `tool_use_end` marks the entry done.
 * - `tool_use_complete` marks a precommitted entry finished (and done).
 */
export function reduceStreamingToolInputs(
	state: readonly StreamingToolInput[],
	chunk: StreamingToolChunk | null | undefined,
): readonly StreamingToolInput[] {
	if (!chunk || typeof chunk.id !== "string" || chunk.id.length === 0) return state;
	const id = chunk.id;
	switch (chunk.type) {
		case "tool_use_start": {
			const entry: StreamingToolInput = {
				id,
				name: typeof chunk.name === "string" ? chunk.name : "",
				partialArgs: "",
				done: false,
			};
			const index = state.findIndex((e) => e.id === id);
			if (index === -1) return [...state, entry];
			return state.map((e, i) => (i === index ? entry : e));
		}
		case "tool_use_args": {
			const delta = chunk.partial_json;
			if (typeof delta !== "string" || delta.length === 0) return state;
			const index = state.findIndex((e) => e.id === id);
			if (index === -1) return state;
			return state.map((e, i) => (i === index ? { ...e, partialArgs: e.partialArgs + delta } : e));
		}
		case "tool_use_end": {
			const index = state.findIndex((e) => e.id === id);
			if (index === -1 || state[index]?.done) return state;
			return state.map((e, i) => (i === index ? { ...e, done: true } : e));
		}
		case "tool_use_complete": {
			const index = state.findIndex((e) => e.id === id);
			if (index === -1) return state;
			const isError = chunk.is_error === true;
			const current = state[index];
			if (current?.done && current.completed?.isError === isError) return state;
			return state.map((e, i) => (i === index ? { ...e, done: true, completed: { isError } } : e));
		}
		default:
			return state;
	}
}

/** Drop the entries whose ids are in `ids` (the calls that persisted or dispatched). */
export function removeStreamingToolInputs(
	state: readonly StreamingToolInput[],
	ids: Iterable<string>,
): readonly StreamingToolInput[] {
	const drop = new Set(ids);
	if (drop.size === 0) return state;
	const next = state.filter((e) => !drop.has(e.id));
	return next.length === state.length ? state : next;
}

/** One top-level argument recovered from a partial JSON object. */
export interface StreamingArgField {
	key: string;
	/** String values are unescaped; other values are their raw JSON text. */
	value: string;
	/** False while the value is still arriving. */
	complete: boolean;
}

/**
 * Recover the top-level fields of a partial JSON object such as
 * `{"path":"src/a.ts","content":"line 1\nline` without waiting for the closing
 * brace. String values are unescaped as far as they have arrived; nested
 * objects and arrays are kept as raw text. A prefix that is not an object
 * yields no fields; callers fall back to the raw text.
 */
export function parsePartialToolArgs(partial: string): StreamingArgField[] {
	const fields: StreamingArgField[] = [];
	let i = skipWhitespace(partial, 0);
	if (partial[i] !== "{") return fields;
	i += 1;
	while (i < partial.length) {
		i = skipWhitespace(partial, i);
		const ch = partial[i];
		if (ch === ",") {
			i += 1;
			continue;
		}
		if (ch !== '"') break;
		const key = readJsonString(partial, i);
		if (!key.closed) break;
		i = skipWhitespace(partial, key.end);
		if (partial[i] !== ":") break;
		i = skipWhitespace(partial, i + 1);
		if (i >= partial.length) {
			fields.push({ key: key.value, value: "", complete: false });
			break;
		}
		if (partial[i] === '"') {
			const value = readJsonString(partial, i);
			fields.push({ key: key.value, value: value.value, complete: value.closed });
			if (!value.closed) break;
			i = value.end;
			continue;
		}
		const raw = readRawValue(partial, i);
		fields.push({ key: key.value, value: raw.value.trim(), complete: raw.closed });
		if (!raw.closed) break;
		i = raw.end;
	}
	return fields;
}

function skipWhitespace(s: string, from: number): number {
	let i = from;
	while (i < s.length && (s[i] === " " || s[i] === "\n" || s[i] === "\r" || s[i] === "\t")) i += 1;
	return i;
}

const SIMPLE_ESCAPES: Record<string, string> = {
	'"': '"',
	"\\": "\\",
	"/": "/",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
};

/** Read a JSON string starting at the opening quote; tolerates a missing close. */
function readJsonString(s: string, start: number): { value: string; end: number; closed: boolean } {
	let out = "";
	let i = start + 1;
	while (i < s.length) {
		const ch = s[i] as string;
		if (ch === '"') return { value: out, end: i + 1, closed: true };
		if (ch !== "\\") {
			out += ch;
			i += 1;
			continue;
		}
		const esc = s[i + 1];
		if (esc === undefined) break;
		if (esc === "u") {
			const hex = s.slice(i + 2, i + 6);
			if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) break;
			out += String.fromCharCode(Number.parseInt(hex, 16));
			i += 6;
			continue;
		}
		out += SIMPLE_ESCAPES[esc] ?? esc;
		i += 2;
	}
	return { value: out, end: s.length, closed: false };
}

/** Read a container through its closing delimiter, or a scalar up to the outer separator. */
function readRawValue(s: string, start: number): { value: string; end: number; closed: boolean } {
	const container = s[start] === "{" || s[start] === "[";
	const closers: string[] = [];
	let inString = false;
	let i = start;
	while (i < s.length) {
		const ch = s[i];
		if (inString) {
			if (ch === "\\") i += 1;
			else if (ch === '"') inString = false;
		} else if (ch === '"') {
			inString = true;
		} else if (ch === "{" || ch === "[") {
			closers.push(ch === "{" ? "}" : "]");
		} else if (ch === "}" || ch === "]") {
			if (closers.length === 0) return { value: s.slice(start, i), end: i, closed: ch === "}" };
			if (closers.pop() !== ch) return { value: s.slice(start), end: s.length, closed: false };
			if (container && closers.length === 0) {
				return { value: s.slice(start, i + 1), end: i + 1, closed: true };
			}
		} else if (ch === "," && closers.length === 0) {
			return { value: s.slice(start, i), end: i, closed: true };
		}
		i += 1;
	}
	return { value: s.slice(start), end: s.length, closed: false };
}

/**
 * Keep the end of a long streaming value: the newest bytes are the ones the
 * operator is watching arrive. Returns the value unchanged when it fits.
 */
export function tailPreview(value: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (value.length <= maxChars) return value;
	return `…${safeSlice(value, value.length - maxChars + 1, value.length)}`;
}

/**
 * Line-aware tail for multi-line previews: keep the last `maxLines` lines,
 * then cap the result at `maxChars`. A height-capped container that clips
 * from the bottom would otherwise hide the newest lines of a long code block.
 */
export function tailLinesPreview(value: string, maxLines: number, maxChars: number): string {
	if (maxLines <= 0) return "";
	const lines = value.split("\n");
	const kept = lines.length > maxLines ? `…\n${lines.slice(-maxLines).join("\n")}` : value;
	return tailPreview(kept, maxChars);
}
