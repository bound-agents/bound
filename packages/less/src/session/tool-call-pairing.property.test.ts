import { expect, test } from "bun:test";
import type { Message } from "@bound/shared";
import fc from "fast-check";
import { collectToolCallPairing, parseContentBlocks } from "./tool-call-pairing";

const id = fc.constantFrom("0", "1", "-1", "__proto__", "0:0000|", "a:b", "");
const invalidFrame = fc.constantFrom("", "[\u001f", "null", "{}", "[null]", '[{"type":1}]');

function message(
	index: number,
	role: Message["role"],
	content: string,
	toolName: string | null,
): Message {
	return {
		id: String(index),
		role,
		content,
		tool_name: toolName,
		thread_id: "fixture",
		model_id: null,
		created_at: "2026-01-01T00:00:00Z",
		modified_at: null,
		host_origin: "fixture",
		deleted: 0,
		exit_code: null,
		metadata: null,
	};
}

test("pairing refines a transcript join across structured calls, legacy rows and malformed framing", () => {
	const frame = fc.record({
		kind: fc.constantFrom("structured", "result", "legacy", "irrelevant"),
		name: id,
		calls: fc.array(id, { maxLength: 3 }),
		legacyText: invalidFrame,
	});
	fc.assert(
		fc.property(fc.array(frame, { minLength: 3, maxLength: 12 }), fc.boolean(), (frames, eager) => {
			const transcript: Message[] = [];
			const calls: { row: number; ids: string[] }[] = [];
			const results: { row: number; id: string }[] = [];
			const observe = () => {
				const resolvedByCall = new Map<string, Set<string>>();
				const unpairedIds: string[] = [];
				for (const [i, { row, ids }] of calls.entries()) {
					const limit = calls[i + 1]?.row ?? transcript.length;
					const completed = (id: string) =>
						results.some((result) => result.row > row && result.row < limit && result.id === id);
					resolvedByCall.set(String(row), new Set(ids.filter(completed)));
					unpairedIds.push(...ids.filter((id) => !completed(id)));
				}
				expect(collectToolCallPairing(transcript)).toEqual({ resolvedByCall, unpairedIds });
			};
			for (const [index, { kind, name, calls: ids, legacyText }] of frames.entries()) {
				if (kind === "structured") {
					const nonempty = ids.filter(Boolean);
					const blocks = [
						{ type: "text", text: name },
						...nonempty.map((id) => ({ type: "tool_use", id, name: "read", input: {} })),
					];
					const content = ` \n${JSON.stringify(blocks)}\t`;
					expect(parseContentBlocks(content)).toEqual(blocks);
					transcript.push(message(index, "tool_call", content, name));
					calls.push({ row: index, ids: nonempty });
				} else if (kind === "legacy") {
					expect(parseContentBlocks(legacyText)).toBeNull();
					transcript.push(message(index, "tool_call", legacyText, name));
					calls.push({ row: index, ids: name ? [name] : [] });
				} else if (kind === "result") {
					transcript.push(message(index, "tool_result", "done", name));
					if (name) results.push({ row: index, id: name });
				} else transcript.push(message(index, "assistant", legacyText, name));
				if (eager) observe();
			}
			observe();
		}),
		{ numRuns: 140 },
	);
});
