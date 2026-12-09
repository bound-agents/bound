import { expect, it } from "bun:test";
import type { StreamChunk } from "@bound/llm";
import fc from "fast-check";
import { parseResponseChunks } from "./stream-parser";

const key = fc.constantFrom("0", "1", "-1", "", "__proto__", ":", "\0", "\x01");
const cuts = fc.array(fc.nat(200), { maxLength: 10 });

function split<T extends string | Uint8Array>(input: T, offsets: number[]) {
	let start = 0;
	return [...offsets.map((n) => n % (input.length + 1)).sort((a, b) => a - b), input.length].map(
		(end) => {
			const part = input.slice(start, end);
			start = end;
			return part;
		},
	);
}

it("preserves raw text, thinking and interleaved tool args across character and UTF-8 cuts", () => {
	const objectArgs = fc.tuple(key, fc.string()).map(([k, v]) => JSON.stringify({ [k]: `${v}é😀` }));
	const args = fc.oneof(
		objectArgs,
		objectArgs.map((s) => s.slice(0, -1)),
		fc.constant(""),
	);
	fc.assert(
		fc.property(
			key,
			args,
			args,
			fc.string(),
			cuts,
			fc.boolean(),
			(id, a, b, text, offsets, length) => {
				const streams = [a, b, `${text}é😀`, "考😀"];
				const ids = [id, `${id}!`];
				const finish = { ...done, finish_reason: length ? "length" : "tool-calls" } as const;
				function frame(parts: string[][]): StreamChunk[] {
					const chunks: StreamChunk[] = ids.map((id, i) => ({
						type: "tool_use_start",
						id,
						name: `tool-${i}`,
					}));
					for (let i = 0; i < Math.max(...parts.map((p) => p.length)); i++) {
						for (const [channel, deltas] of parts.entries()) {
							const delta = deltas[i];
							if (delta === undefined) continue;
							if (channel < 2)
								chunks.push({ type: "tool_use_args", id: ids[channel], partial_json: delta });
							else chunks.push({ type: channel === 2 ? "text" : "thinking", content: delta });
						}
						chunks.push({ type: "heartbeat" });
					}
					for (const id of ids) chunks.push({ type: "tool_use_end", id });
					return [...chunks, finish];
				}
				const expected = parseResponseChunks(frame(streams.map((s) => [s])));
				expect(expected.textContent).toBe(streams[2]);
				expect(expected.thinking).toBe(streams[3]);
				expect(expected.toolCalls.map((c) => c.argsJson)).toEqual([a || "{}", b || "{}"]);
				expect(parseResponseChunks(frame(streams.map((s) => split(s, offsets))))).toEqual(expected);
				const utf8Parts = streams.map((s) => {
					// Transport decodes byte fragments; the parser receives string deltas.
					const bytes = new TextEncoder().encode(s);
					const decoder = new TextDecoder("utf-8", { fatal: true });
					return [
						...split(bytes, [...offsets, Math.max(0, bytes.length - 2)]).map((part) =>
							decoder.decode(part, { stream: true }),
						),
						decoder.decode(),
					];
				});
				expect(parseResponseChunks(frame(utf8Parts))).toEqual(expected);
			},
		),
		{ numRuns: 80 },
	);
});

const done = {
	type: "done",
	usage: {
		input_tokens: 1,
		output_tokens: 2,
		cache_read_tokens: null,
		cache_write_tokens: null,
		estimated: false,
	},
} as const;

it("gives repeated tool blocks distinct IDs without shadowing provider IDs", () => {
	fc.assert(
		fc.property(
			key,
			fc.constantFrom("future", "reused", "empty"),
			fc.array(key, { maxLength: 8 }),
			(id, mode, tail) => {
				const candidate = mode === "empty" ? "" : `${id}!`;
				const ids = [...(mode === "future" ? [id, id, candidate] : [id, id, id]), ...tail];
				const chunks = ids.flatMap((id, index): StreamChunk[] => [
					{ type: "tool_use_start", id, name: `tool-${index}` },
					{ type: "tool_use_args", id, partial_json: `{"index":${index}}` },
					{ type: "tool_use_end", id },
				]);
				const { toolCalls } = parseResponseChunks(chunks, { duplicateIdFactory: () => candidate });
				expect(toolCalls.map((c) => c.input)).toEqual(ids.map((_, index) => ({ index })));
				expect(new Set(toolCalls.map((c) => c.id)).size).toBe(ids.length);
				ids.forEach((id, i) => {
					if (ids.indexOf(id) === i) expect(toolCalls[i].id).toBe(id);
				});
			},
		),
		{ numRuns: 60 },
	);
});
