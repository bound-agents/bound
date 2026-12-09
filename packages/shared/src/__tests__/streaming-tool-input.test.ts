import { describe, expect, it } from "bun:test";
import {
	parsePartialToolArgs,
	reduceStreamingToolInputs,
	removeStreamingToolInputs,
	type StreamingToolInput,
	tailLinesPreview,
	tailPreview,
} from "../streaming-tool-input";

describe("reduceStreamingToolInputs", () => {
	it("accumulates start → args → end per id", () => {
		let s: readonly StreamingToolInput[] = [];
		s = reduceStreamingToolInputs(s, { type: "tool_use_start", id: "a", name: "bash" });
		s = reduceStreamingToolInputs(s, { type: "tool_use_args", id: "a", partial_json: '{"comm' });
		s = reduceStreamingToolInputs(s, {
			type: "tool_use_args",
			id: "a",
			partial_json: 'and":"ls"}',
		});
		expect(s).toEqual([{ id: "a", name: "bash", partialArgs: '{"command":"ls"}', done: false }]);
		s = reduceStreamingToolInputs(s, { type: "tool_use_end", id: "a" });
		expect(s[0]?.done).toBe(true);
	});

	it("keeps parallel calls separate and in start order", () => {
		let s: readonly StreamingToolInput[] = [];
		s = reduceStreamingToolInputs(s, { type: "tool_use_start", id: "a", name: "read" });
		s = reduceStreamingToolInputs(s, { type: "tool_use_start", id: "b", name: "write" });
		s = reduceStreamingToolInputs(s, { type: "tool_use_args", id: "b", partial_json: "{}" });
		expect(s.map((e) => [e.id, e.partialArgs])).toEqual([
			["a", ""],
			["b", "{}"],
		]);
	});

	it("restarts an entry on a repeated start and ignores orphan deltas", () => {
		let s: readonly StreamingToolInput[] = [];
		s = reduceStreamingToolInputs(s, { type: "tool_use_start", id: "a", name: "x" });
		s = reduceStreamingToolInputs(s, { type: "tool_use_args", id: "a", partial_json: "{" });
		s = reduceStreamingToolInputs(s, { type: "tool_use_start", id: "a", name: "y" });
		expect(s).toEqual([{ id: "a", name: "y", partialArgs: "", done: false }]);
		const before = s;
		s = reduceStreamingToolInputs(s, { type: "tool_use_args", id: "zz", partial_json: "{" });
		s = reduceStreamingToolInputs(s, { type: "tool_use_end", id: "zz" });
		expect(s).toBe(before);
	});

	it("returns the same array for non-tool chunks", () => {
		const s: readonly StreamingToolInput[] = [];
		expect(reduceStreamingToolInputs(s, { type: "text" })).toBe(s);
		expect(reduceStreamingToolInputs(s, { type: "thinking", id: "q" })).toBe(s);
		expect(reduceStreamingToolInputs(s, null)).toBe(s);
	});
});

describe("removeStreamingToolInputs", () => {
	it("drops listed ids and preserves identity when nothing matches", () => {
		const s: StreamingToolInput[] = [
			{ id: "a", name: "x", partialArgs: "", done: true },
			{ id: "b", name: "y", partialArgs: "", done: false },
		];
		expect(removeStreamingToolInputs(s, ["a"]).map((e) => e.id)).toEqual(["b"]);
		expect(removeStreamingToolInputs(s, ["nope"])).toBe(s);
		expect(removeStreamingToolInputs(s, [])).toBe(s);
	});
});

describe("parsePartialToolArgs", () => {
	it("recovers complete and in-progress string fields with escapes", () => {
		expect(parsePartialToolArgs('{"path":"src/a.ts","content":"line 1\\nline \\"2')).toEqual([
			{ key: "path", value: "src/a.ts", complete: true },
			{ key: "content", value: 'line 1\nline "2', complete: false },
		]);
	});

	it("keeps non-string values raw, including nested structures", () => {
		expect(parsePartialToolArgs('{"n": 12, "flag":true,"opts":{"a":[1,"}"]},"z":null}')).toEqual([
			{ key: "n", value: "12", complete: true },
			{ key: "flag", value: "true", complete: true },
			{ key: "opts", value: '{"a":[1,"}"]}', complete: true },
			{ key: "z", value: "null", complete: true },
		]);
	});

	it("reports a key whose value has not started yet", () => {
		expect(parsePartialToolArgs('{"command": ')).toEqual([
			{ key: "command", value: "", complete: false },
		]);
	});

	it("decodes unicode escapes and stops cleanly on a truncated escape", () => {
		expect(parsePartialToolArgs('{"s":"caf\\u00e9 \\u00')).toEqual([
			{ key: "s", value: "café ", complete: false },
		]);
	});

	it("yields nothing for non-object or empty prefixes and half keys", () => {
		expect(parsePartialToolArgs("")).toEqual([]);
		expect(parsePartialToolArgs("[1,2]")).toEqual([]);
		expect(parsePartialToolArgs('{"pa')).toEqual([]);
	});
	it("marks a closed array complete without waiting for an outer separator", () => {
		expect(parsePartialToolArgs('{"":[]')).toEqual([{ key: "", value: "[]", complete: true }]);
	});

	it("does not treat a mismatched closer as completing a container", () => {
		expect(parsePartialToolArgs('{"":{]}')).toEqual([{ key: "", value: "{]}", complete: false }]);
	});
});

describe("tailPreview", () => {
	it("keeps short values and trims long ones to their tail", () => {
		expect(tailPreview("abc", 5)).toBe("abc");
		expect(tailPreview("abcdefgh", 4)).toBe("…fgh");
		expect(tailPreview("abc", 0)).toBe("");
	});
	it("does not retain half a surrogate pair at the tail cutoff", () => {
		expect(tailPreview("a😀", 2)).toBe("…");
	});
});

describe("tailLinesPreview", () => {
	it("keeps the newest lines of a long multi-line value", () => {
		const value = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
		const out = tailLinesPreview(value, 8, 600);
		expect(out.endsWith("line 20")).toBe(true);
		expect(out).toContain("line 13");
		expect(out).not.toContain("line 12");
		expect(out.startsWith("…\n")).toBe(true);
	});

	it("leaves short values alone and still caps characters", () => {
		expect(tailLinesPreview("a\nb", 8, 600)).toBe("a\nb");
		expect(tailLinesPreview("abcdefgh", 8, 4)).toBe("…fgh");
		expect(tailLinesPreview("abc", 0, 10)).toBe("");
	});
});
