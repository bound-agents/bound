import { expect, test } from "bun:test";
import type { LLMMessage } from "@bound/llm";
import fc from "fast-check";
import { foldMessages, listSkippedIndices } from "../tool-cycle-fold";

const key = fc.constantFrom("0", "1", "-1", "__proto__", "]|=");
const cycle = fc.record({
	ids: fc.uniqueArray(key, { minLength: 1, maxLength: 3 }),
	reverse: fc.boolean(),
	serialized: fc.boolean(),
});

test("each slice accounts for its sources and associates results by call id within a cycle", () => {
	fc.assert(
		fc.property(fc.array(cycle, { minLength: 1, maxLength: 3 }), (cycles) => {
			const messages: LLMMessage[] = [];
			const toolIds = new Map<number, string[]>();
			for (const { ids, reverse, serialized } of cycles) {
				const blocks = ids.map((id) => ({
					type: "tool_use" as const,
					id,
					name: "probe",
					input: { key: id },
				}));
				toolIds.set(messages.length, ids);
				messages.push({ role: "tool_call", content: serialized ? JSON.stringify(blocks) : blocks });
				for (const id of reverse ? ids.toReversed() : ids) {
					messages.push({ role: "tool_result", tool_use_id: id, content: `output for ${id}` });
				}
				messages.push({ role: "developer", content: "skip" });
			}
			for (let start = 0; start <= messages.length; start++) {
				for (let end = start; end <= messages.length; end++) {
					const lines = foldMessages(messages, start, end);
					const covered = lines
						.filter((l) => l.groupStart)
						.flatMap((l) => {
							expect(l.sourceCount).toBe(l.sourceEnd - l.sourceStart);
							return Array.from({ length: l.sourceCount }, (_, i) => l.sourceStart + i);
						});
					const indices = Array.from({ length: end - start }, (_, i) => start + i);
					expect(covered).toEqual(indices.filter((i) => messages[i].role !== "developer"));
					expect(listSkippedIndices(messages, start, end)).toEqual(
						indices.filter((i) => messages[i].role === "developer"),
					);
					for (const [call, ids] of toolIds) {
						if (call < start || call >= end) continue;
						const results = messages.slice(call + 1, Math.min(end, call + ids.length + 1));
						expect(lines.filter((l) => l.sourceStart === call).map((l) => l.text)).toEqual(
							ids.map((id) => {
								const body = results.find((r) => r.tool_use_id === id)?.content ?? "(no result)";
								return `[tool] probe(${id}) → ${body}`;
							}),
						);
					}
				}
			}
		}),
		{ numRuns: 30 },
	);
});

test("read actions ignore exit-code text in raw file lines but report framed failures", () => {
	fc.assert(
		fc.property(key, fc.integer({ min: 1, max: 9 }), fc.boolean(), (path, status, serialized) => {
			const call: LLMMessage = {
				role: "tool_call",
				content: [{ type: "tool_use", id: "1", name: "boundless_read", input: { path } }],
			};
			for (const [text, suffix] of [
				[`1:abcd|Exit code: ${status}`, ""],
				[`1\tExit code: ${status}`, ""],
				[`Exit code: ${status}\nstdout:\n`, ` -> exit ${status}`],
			]) {
				const blocks = [{ type: "text" as const, text }];
				const result: LLMMessage = {
					role: "tool_result",
					tool_use_id: "1",
					content: serialized ? JSON.stringify(blocks) : blocks,
				};
				expect(foldMessages([call, result], 0, 2)[0].text).toBe(`[read] ${path}${suffix}`);
			}
		}),
		{ numRuns: 25 },
	);
});
