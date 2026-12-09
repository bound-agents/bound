import { expect, test } from "bun:test";
import type { LLMMessage } from "@bound/llm";
import { countContentTokens } from "@bound/shared";
import fc from "fast-check";
import { compactStoredMessagesInPlace, stripThinkingFromToolCall } from "../warm-compaction";

const callId = fc.constantFrom("0", "1", "-1", "__proto__", "[a]=");
const operation = fc.oneof(
	fc.record({
		kind: fc.constant("pair" as const),
		id: callId,
		size: fc.constantFrom(499, 500, 501, 900),
	}),
	fc.constant({ kind: "user" as const }),
	fc.record({
		kind: fc.constant("compact" as const),
		wiggle: fc.constantFrom(-1, 0, 1),
		eager: fc.boolean(),
	}),
);
const sum = (messages: LLMMessage[]) =>
	messages.reduce((total, msg) => total + countContentTokens(msg.content), 0);

test("warm compaction charges exactly its observed savings and preserves tool pair identity across appends", () => {
	fc.assert(
		fc.property(fc.array(operation, { minLength: 3, maxLength: 12 }), (steps) => {
			const messages: LLMMessage[] = [];
			const stubs = new Set<number>();
			for (const step of [...steps, { kind: "compact" as const, wiggle: -1, eager: true }]) {
				if (step.kind === "user") messages.push({ role: "user", content: "next" });
				else if (step.kind === "pair") {
					const call = [
						{ type: "thinking", thinking: "private" },
						{ type: "tool_use", id: step.id, name: "probe", input: {} },
					];
					messages.push({ role: "tool_call", content: JSON.stringify(call) });
					messages.push({
						role: "tool_result",
						tool_use_id: step.id,
						content: "p".repeat(step.size),
					});
				} else {
					const previous = structuredClone(messages);
					const anchor = previous.findLastIndex((msg) => msg.role === "user");
					const boundary = anchor < 0 ? Math.max(0, previous.length - 2) : anchor;
					const newlyStubbed = previous.flatMap((m, i) =>
						m.role === "tool_result" && i < boundary && m.content.length > 500 && !stubs.has(i)
							? [i]
							: [],
					);
					const estimate = sum(previous);
					const opts = {
						recentWindow: 2,
						contextWindow: 10_000,
						truncationTargetTokens: Math.max(0, estimate + step.wiggle),
						threadId: "thread",
					};
					const result = compactStoredMessagesInPlace(messages, {
						...opts,
						precomputedEstimate: step.eager ? estimate : undefined,
					});
					const twin = structuredClone(previous);
					expect(
						compactStoredMessagesInPlace(twin, {
							...opts,
							precomputedEstimate: step.eager ? undefined : estimate,
						}),
					).toEqual(result);
					expect(twin).toEqual(messages);
					expect(result.tokensSaved).toBe(estimate - sum(messages));
					expect(result.stubbedToolResults).toBe(newlyStubbed.length);
					expect(result.compacted).toBe(result.stubbedToolResults + result.thinkingStripped > 0);
					expect(messages.slice(boundary)).toEqual(previous.slice(boundary));
					expect(messages.map((m) => [m.role, m.tool_use_id])).toEqual(
						previous.map((m) => [m.role, m.tool_use_id]),
					);
					for (const i of newlyStubbed) {
						stubs.add(i);
						expect(messages[i].content).toContain("[Tool result truncated for inline display");
					}
					for (let i = 0; i < previous.length; i++) {
						const next = messages[i];
						if (next.role !== "tool_call") continue;
						const uses = JSON.parse(String(next.content)).filter(
							(b: { type: string }) => b.type === "tool_use",
						);
						expect(uses.map((u: { id: string }) => u.id)).toEqual([messages[i + 1].tool_use_id]);
					}
					expect(compactStoredMessagesInPlace(messages, opts).compacted).toBe(false);
				}
			}
		}),
		{ numRuns: 50 },
	);
});

test("strip thinking preserves the tool block even when JSON type text is escaped", () => {
	fc.assert(
		fc.property(callId, fc.boolean(), (id, escaped) => {
			const tool = { type: "tool_use", id, name: "probe", input: {} };
			const frame = `[{"type":"${escaped ? "\\u0074hinking" : "thinking"}"},${JSON.stringify(tool)}]`;
			expect(JSON.parse(stripThinkingFromToolCall(frame))).toEqual([tool]);
		}),
		{ numRuns: 25 },
	);
});
