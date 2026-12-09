import { expect, test } from "bun:test";
import fc from "fast-check";
import {
	parsePartialToolArgs,
	reduceStreamingToolInputs,
	removeStreamingToolInputs,
	type StreamingToolInput,
} from "../streaming-tool-input";

const key = fc.constantFrom("0", "1", "-1", "", "__proto__", `":{},[]`, "\\");
const text = fc
	.array(fc.oneof(key, fc.constantFrom("😀", "\n", "\t", "a")), { maxLength: 6 })
	.map((pieces) => pieces.join(""));
const cuts = fc.array(fc.nat(200), { maxLength: 20 });
const raw = fc.oneof(
	fc.integer(),
	fc.boolean(),
	fc.constant(null),
	text.map((s) => ({ a: [s] })),
);

function chunks(s: string, offsets: number[]): string[] {
	const boundaries = [0, ...offsets.map((n) => n % (s.length + 1)).sort((a, b) => a - b), s.length];
	return boundaries.slice(1).map((end, i) => s.slice(boundaries[i], end));
}

test("arbitrary UTF-16 chunk cuts preserve wire-order fields, raw framing, and escapes", () => {
	fc.assert(
		fc.property(
			fc.array(fc.tuple(key, fc.oneof(text, raw)), { minLength: 1, maxLength: 6 }),
			cuts,
			(entries, offsets) => {
				// Build from entries rather than an object: duplicate and integer-like keys retain wire order.
				const wire = `{ ${entries.map(([k, v]) => `${JSON.stringify(k)} : ${JSON.stringify(v)}`).join(" ,\r\n")} }`;
				const start = reduceStreamingToolInputs([], {
					type: "tool_use_start",
					id: "1",
					name: "test",
				});
				const append = (s: readonly StreamingToolInput[], partial_json: string) =>
					reduceStreamingToolInputs(s, { type: "tool_use_args", id: "1", partial_json });
				const folded = chunks(wire, offsets).reduce(append, start);
				expect(folded).toEqual(append(start, wire));
				expect(parsePartialToolArgs(folded[0].partialArgs)).toEqual(
					entries.map(([key, v]) => ({
						key,
						value: typeof v === "string" ? v : JSON.stringify(v),
						complete: true,
					})),
				);
			},
		),
		{ numRuns: 100 },
	);
});

test("a closed array or object is complete before the outer separator arrives", () => {
	fc.assert(
		fc.property(key, text, fc.boolean(), (k, s, array) => {
			const value = JSON.stringify(array ? [s] : { s });
			const frame = `{${JSON.stringify(k)}: `;
			expect(parsePartialToolArgs(frame + value.slice(0, -1))).toEqual([
				{ key: k, value: value.slice(0, -1), complete: false },
			]);
			expect(parsePartialToolArgs(frame + value)).toEqual([{ key: k, value, complete: true }]);
		}),
		{ numRuns: 50 },
	);
});

const operation = fc.record({
	type: fc.constantFrom(
		"tool_use_start",
		"tool_use_args",
		"tool_use_args",
		"tool_use_end",
		"remove",
		"text",
	),
	id: key,
	name: key,
	delta: text,
	offsets: cuts,
});

test("parallel calls refine an ordered map, both eagerly and after a delayed observation", () => {
	fc.assert(
		fc.property(fc.array(operation, { minLength: 3, maxLength: 12 }), (ops) => {
			for (const eager of [true, false]) {
				const model = new Map<string, { name: string; parts: string[]; done: boolean }>();
				let state: readonly StreamingToolInput[] = [];
				const observe = () =>
					expect(state).toEqual(
						Array.from(model, ([id, row]) => ({
							id,
							name: row.name,
							done: row.done,
							partialArgs: row.parts.join(""),
						})),
					);
				for (const { type, id, name, delta, offsets } of ops) {
					const previous = state;
					const row = model.get(id);
					let changed = false;
					if (type === "remove") {
						changed = model.delete(id);
						state = removeStreamingToolInputs(state, [id]);
					} else if (type === "tool_use_args") {
						if (row && delta) {
							row.parts.push(delta);
							changed = true;
						}
						for (const partial_json of chunks(delta, offsets)) {
							state = reduceStreamingToolInputs(state, { type, id, partial_json });
						}
					} else {
						if (id && type === "tool_use_start") {
							model.set(id, { name, parts: [], done: false });
							changed = true;
						} else if (row && type === "tool_use_end" && !row.done) {
							row.done = true;
							changed = true;
						}
						state = reduceStreamingToolInputs(state, { type, id, name });
					}
					if (!changed) expect(state).toBe(previous);
					if (eager) observe();
				}
				observe();
			}
		}),
		{ numRuns: 120 },
	);
});
