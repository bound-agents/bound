/**
 * #1061: a call with no stored result is never described as completed. The sanitizer only knows
 * that no result row exists, so the text it fills in says that and nothing more.
 */

import { describe, expect, it } from "bun:test";
import type { Message } from "@bound/shared";
import { sanitizeToolPairs } from "../index";

const NOW_ISO = "2026-12-30T01:00:00.000Z";
const MISSING =
	"Tool execution result not recorded: the call may or may not have run, and may still be running. Check its effects before repeating it.";

function msg(role: Message["role"], id: string, content: string, toolName: string | null = null) {
	return {
		id,
		thread_id: "t1",
		role,
		content,
		model_id: null,
		tool_name: toolName,
		created_at: NOW_ISO,
		modified_at: NOW_ISO,
		host_origin: "test",
		deleted: 0,
		exit_code: null,
		metadata: null,
	} satisfies Message;
}

const call = (id: string, ...uses: string[]) =>
	msg(
		"tool_call",
		id,
		JSON.stringify(uses.map((u) => ({ type: "tool_use", id: u, name: "edit", input: {} }))),
	);
const run = (messages: Message[]) =>
	sanitizeToolPairs({ messages, threadId: "t1", nowIso: NOW_ISO });

describe("text for a call with no stored result (#1061)", () => {
	it("a single unanswered call at the end of the history", () => {
		const out = run([msg("user", "u1", "go"), call("c1", "tuA")]);
		expect(out.map((m) => m.id)).toEqual(["u1", "c1", "synthetic-close-c1-0"]);
		expect(out[2].tool_name).toBe("tuA");
		expect(out[2].content).toBe(MISSING);
	});

	it("a partly answered batch at the end of the history", () => {
		const out = run([
			msg("user", "u1", "go"),
			call("c1", "tuA", "tuB", "tuC"),
			msg("tool_result", "rA", "done", "tuA"),
		]);
		expect(out.map((m) => [m.id, m.tool_name])).toEqual([
			["u1", null],
			["c1", null],
			["rA", "tuA"],
			["synthetic-close-c1-0", "tuB"],
			["synthetic-close-c1-1", "tuC"],
		]);
		expect(out[2].content).toBe("done");
		expect(out.slice(3).map((m) => m.content)).toEqual([MISSING, MISSING]);
	});

	it("uses the same text when another message follows the call", () => {
		// An assistant message is not hoisted ahead of the call, so the call is not last.
		const out = run([call("c1", "tuA"), msg("assistant", "a2", "still there?")]);
		expect(out.map((m) => m.id)).toEqual(["c1", "synthetic-c1-0", "a2"]);
		expect(out[1].content).toBe(MISSING);
	});

	it("uses the same text when a new call starts before the old one has a result", () => {
		const out = run([call("c1", "tuA"), call("c2", "tuB"), msg("tool_result", "rB", "ok", "tuB")]);
		expect(out.map((m) => m.id)).toEqual(["c1", "synthetic-c1-0", "c2", "rB"]);
		expect(out[1].content).toBe(MISSING);
	});

	it("leaves a valid history byte-identical", () => {
		const input = [
			msg("user", "u1", "go"),
			call("c1", "tuA", "tuB"),
			msg("tool_result", "rA", "a", "tuA"),
			msg("tool_result", "rB", "b", "tuB"),
			msg("assistant", "a1", "done"),
		];
		expect(JSON.stringify(run(input))).toBe(JSON.stringify(input));
	});
});
