/**
 * #1066: a developer message (a stored notification) that is followed by more
 * assistant or tool history stays where it was stored. Only the trailing run
 * of developer messages (the varying tail and anything after the last turn)
 * rides at the end of the request.
 */

import { describe, expect, it } from "bun:test";
import { modelMessageSchema } from "ai";
import { toModelMessages } from "../bridge";
import type { LLMMessage } from "../types";

const user: LLMMessage = { role: "user", content: "start the board" };
const a1: LLMMessage = { role: "assistant", content: "reply one" };
const a2: LLMMessage = { role: "assistant", content: "reply two" };
const a3: LLMMessage = { role: "assistant", content: "reply three" };
const n1: LLMMessage = { role: "developer", content: "NOTICE-ONE" };
const n2: LLMMessage = { role: "developer", content: "NOTICE-TWO" };
const tail: LLMMessage = { role: "developer", content: "VARYING-TAIL" };

function text(message: { content: unknown }): string {
	if (typeof message.content === "string") return message.content;
	return (message.content as Array<{ type: string; text?: string }>)
		.map((part) => part.text ?? "")
		.join("");
}

function call(id: string): LLMMessage {
	return {
		role: "tool_call",
		content: [{ type: "tool_use", id, name: "bash", input: { command: "echo" } }],
	};
}

function result(id: string): LLMMessage {
	return { role: "tool_result", content: "ok", tool_use_id: id };
}

for (const midConversationSystem of [false, true]) {
	describe(`settled developer messages (midConversationSystem ${midConversationSystem})`, () => {
		const opts = { midConversationSystem };

		it("keeps each notification between the replies it arrived between", () => {
			const out = toModelMessages([user, a1, n1, a2, n2, a3, tail], opts);
			expect(out.map((m) => m.role)).toEqual([
				"user",
				"assistant",
				"user",
				"assistant",
				"user",
				"assistant",
				"user",
			]);
			expect(text(out[2])).toContain("NOTICE-ONE");
			expect(text(out[4])).toContain("NOTICE-TWO");
			expect(text(out[6])).toContain("VARYING-TAIL");
			expect(text(out[6])).not.toContain("NOTICE");
			expect(modelMessageSchema.array().safeParse(out).success).toBe(true);
		});

		it("renders an earlier turn's history to the same prefix on a later turn", () => {
			const earlier = toModelMessages([user, a1, n1, a2, tail], opts);
			const later = toModelMessages([user, a1, n1, a2, n2, a3, tail], opts);
			expect(JSON.stringify(later.slice(0, 4))).toBe(JSON.stringify(earlier.slice(0, 4)));
		});

		it("keeps a notification between tool rounds without splitting a call from its result", () => {
			const out = toModelMessages(
				[user, call("t1"), result("t1"), n1, call("t2"), result("t2"), tail],
				opts,
			);
			expect(out.map((m) => m.role)).toEqual([
				"user",
				"assistant",
				"tool",
				"user",
				"assistant",
				"tool",
				"user",
			]);
			expect(text(out[3])).toContain("NOTICE-ONE");
			expect(text(out[6])).toContain("VARYING-TAIL");
			expect(text(out[6])).not.toContain("NOTICE-ONE");
		});

		it("does not put a notification between parallel tool results", () => {
			const out = toModelMessages(
				[
					user,
					{
						role: "tool_call",
						content: [
							{ type: "tool_use", id: "p1", name: "bash", input: {} },
							{ type: "tool_use", id: "p2", name: "bash", input: {} },
						],
					},
					result("p1"),
					n1,
					result("p2"),
					a1,
				],
				opts,
			);
			expect(out.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user", "assistant"]);
			expect((out[2].content as unknown[]).length).toBe(2);
			expect(text(out[3])).toContain("NOTICE-ONE");
		});
	});
}

describe("settled developer after a user message", () => {
	it("attaches to that user message, not the end, without midConversationSystem", () => {
		const out = toModelMessages([user, n1, a1, tail]);
		expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
		expect(text(out[0])).toContain("NOTICE-ONE");
		expect(text(out[2])).not.toContain("NOTICE-ONE");
	});

	it("still rides as a native system message before the reply with midConversationSystem", () => {
		const out = toModelMessages([user, n1, a1, tail], { midConversationSystem: true });
		expect(out.map((m) => m.role)).toEqual(["user", "system", "assistant", "user"]);
		expect(out[1].content).toBe("NOTICE-ONE");
	});
});
